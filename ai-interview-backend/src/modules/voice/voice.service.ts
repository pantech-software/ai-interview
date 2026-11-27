import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { isObjectId, sleep } from '../../lib/util.js';
import { InterviewMessage } from '../../models/InterviewMessage.js';
import { loadOwnedSession } from '../engine/orchestrator.js';
import { recordUsage } from '../usage/usage.service.js';
import { clearTTSBlocked, getTTSProvider, markTTSBlocked, ttsConfigStatus, TTSError, type TTSProvider, type TTSResult } from './tts.js';

/**
 * In-memory LRU so replaying a question does not re-bill TTS. WAV audio is ~48 KB per second
 * of speech, so the cache is bounded by total bytes as well as entry count.
 */
const CACHE_MAX_ENTRIES = 100;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const cache = new Map<string, TTSResult>();
let cacheBytes = 0;
function cacheGet(key: string) {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}
function cachePut(key: string, value: TTSResult) {
  const prev = cache.get(key);
  if (prev) {
    cacheBytes -= prev.audio.length;
    cache.delete(key);
  }
  cache.set(key, value);
  cacheBytes += value.audio.length;
  while (cache.size > CACHE_MAX_ENTRIES || (cacheBytes > CACHE_MAX_BYTES && cache.size > 1)) {
    const oldest = cache.keys().next().value!;
    cacheBytes -= cache.get(oldest)!.audio.length;
    cache.delete(oldest);
  }
}

/** Concurrent requests for the same speech share one provider call (no duplicate billing). */
const inflight = new Map<string, Promise<TTSResult>>();

export function clearSpeechCache() {
  cache.clear();
  cacheBytes = 0;
  inflight.clear();
  clearTTSBlocked();
}

export async function voiceStatus() {
  return ttsConfigStatus();
}

export interface SpeechResult extends TTSResult {
  /** True when served from cache (or joined an in-flight request), i.e. no new provider call. */
  cached: boolean;
  /** Wall-clock time to obtain the audio for this request, including retries. */
  latencyMs: number;
}

/**
 * Synthesises speech for a stored interviewer message. The text is always the persisted
 * message content; clients cannot supply text, so the voice always matches the transcript.
 */
export async function speechForMessage(userId: string, sessionId: string, messageId: string): Promise<SpeechResult> {
  const started = Date.now();
  const session = await loadOwnedSession(userId, sessionId);
  if (!isObjectId(messageId)) throw Errors.notFound('Message');
  const message = await InterviewMessage.findOne({ _id: messageId, sessionId: session._id, role: 'interviewer' });
  if (!message) throw Errors.notFound('Message');

  // A recent failure is reported by /voice/status, but every request (including "Retry voice")
  // really calls Gemini, so a fixed key/model works immediately.
  const status = ttsConfigStatus({ ignoreBlock: true });
  const provider = getTTSProvider();
  if (!status.available || !provider) {
    throw new AppError(503, 'TTS_NOT_CONFIGURED', status.reason ?? 'Voice output is not configured');
  }

  const key = `${message._id.toString()}:${provider.name}:${status.model}:${status.voice}`;
  const cached = cacheGet(key);
  if (cached) return { ...cached, cached: true, latencyMs: Date.now() - started };
  const pending = inflight.get(key);
  if (pending) return { ...(await pending), cached: true, latencyMs: Date.now() - started };

  const work = synthesize(provider, key, message.content, { userId, sessionId, language: session.config.language });
  inflight.set(key, work);
  try {
    const result = await work;
    return { ...result, cached: false, latencyMs: Date.now() - started };
  } finally {
    inflight.delete(key);
  }
}

async function synthesize(
  provider: TTSProvider,
  key: string,
  text: string,
  ctx: { userId: string; sessionId: string; language: string },
): Promise<TTSResult> {
  const started = Date.now();
  let attempts = 0;
  let lastErr: TTSError | null = null;
  const usage = (success: boolean, errorCode?: string) =>
    recordUsage({
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      kind: 'tts',
      provider: provider.name,
      operation: 'speech',
      characters: text.length,
      latencyMs: Date.now() - started,
      attempts,
      success,
      errorCode,
    });

  for (let attempt = 0; attempt < 2; attempt++) {
    attempts++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.TTS_TIMEOUT_MS);
    const attemptStarted = Date.now();
    try {
      const result = await provider.synthesize(text, { language: ctx.language, signal: controller.signal });
      cachePut(key, result);
      clearTTSBlocked();
      logger.info(
        { tts: provider.name, chars: text.length, bytes: result.audio.length, attempts, providerMs: Date.now() - attemptStarted, totalMs: Date.now() - started },
        'tts synthesized',
      );
      await usage(true);
      return result;
    } catch (err) {
      lastErr = err instanceof TTSError ? err : new TTSError((err as Error).message, true);
      logger.warn({ tts: provider.name, attempt: attempts, status: lastErr.status, code: lastErr.providerCode, ms: Date.now() - attemptStarted, err: lastErr.message }, 'tts attempt failed');
      if (!lastErr.retryable) break;
      await sleep(300);
    } finally {
      clearTimeout(timer);
    }
  }
  await usage(false, lastErr?.retryable ? 'TTS_TRANSIENT' : 'TTS_FAILED');

  const reason = ttsFailureReason(lastErr);
  // Configuration problems (key, model, voice) will fail for every message: report them in /voice/status.
  if (lastErr && !lastErr.retryable && lastErr.providerCode !== 'BLOCKED') markTTSBlocked(reason);
  throw new AppError(
    503,
    'TTS_UNAVAILABLE',
    reason,
    { providerStatus: lastErr?.status ?? null, providerCode: lastErr?.providerCode ?? null },
    lastErr?.retryable ?? false,
  );
}

/** Candidate-safe explanation of a Gemini TTS failure. Never includes the key. */
export function ttsFailureReason(err: TTSError | null): string {
  const tail = ' The interview continues in text.';
  if (!err) return `Voice output is temporarily unavailable.${tail}`;
  if (err.providerCode === 'TIMEOUT') return `Gemini TTS did not respond within ${env.TTS_TIMEOUT_MS} ms.${tail}`;
  if (err.status === 401 || err.status === 403 || err.providerCode === 'PERMISSION_DENIED' || err.providerCode === 'UNAUTHENTICATED') {
    return `Gemini rejected the API key (${err.status ?? ''} ${err.providerCode ?? ''}). Check GEMINI_TTS_API_KEY and that the Generative Language API is enabled for it.${tail}`;
  }
  if (err.status === 404) {
    return `Gemini does not recognise the TTS model "${env.GEMINI_TTS_MODEL}" (404). Check GEMINI_TTS_MODEL.${tail}`;
  }
  if (err.status === 400) {
    return /api key/i.test(err.message)
      ? `Gemini rejected the API key. Check GEMINI_TTS_API_KEY.${tail}`
      : `Gemini rejected the TTS request (400 ${err.providerCode ?? ''}). Check GEMINI_TTS_MODEL and GEMINI_TTS_VOICE ("${env.GEMINI_TTS_VOICE}").${tail}`;
  }
  if (err.status === 429) return `Gemini TTS rate limit or quota reached.${tail}`;
  if (err.providerCode === 'BLOCKED') return `Gemini declined to voice this message.${tail}`;
  if (err.providerCode === 'BAD_AUDIO' && !err.retryable) return `Gemini returned audio in a format that cannot be played.${tail}`;
  return `Voice output is temporarily unavailable.${tail}`;
}
