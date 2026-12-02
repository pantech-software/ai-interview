import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { isObjectId, sleep } from '../../lib/util.js';
import { InterviewMessage } from '../../models/InterviewMessage.js';
import { loadOwnedSession } from '../engine/orchestrator.js';
import { recordUsage } from '../usage/usage.service.js';
import { clearTTSBlocked, elevenLabsFetch, getTTSProvider, markTTSBlocked, ttsConfigStatus, TTSError, type TTSProvider, type TTSResult } from './tts.js';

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
  // really calls ElevenLabs, so a fixed key/voice works immediately.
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
  // Account/configuration problems (key, permissions, plan, voice, quota) fail for every message:
  // report them in /voice/status so clients stop requesting audio until fixed or retried.
  if (lastErr && !lastErr.retryable) markTTSBlocked(reason);
  throw new AppError(
    503,
    'TTS_UNAVAILABLE',
    reason,
    { providerStatus: lastErr?.status ?? null, providerCode: lastErr?.providerCode ?? null },
    lastErr?.retryable ?? false,
  );
}

/**
 * Candidate-safe explanation of an ElevenLabs failure, one per failure class. Never includes the
 * key. Mentions the env variable to fix, since only the server operator can change it.
 */
export function ttsFailureReason(err: TTSError | null): string {
  const tail = ' The interview continues in text.';
  if (!err) return `Voice output is temporarily unavailable.${tail}`;
  const voice = env.ELEVENLABS_VOICE_ID ?? '';
  const code = err.providerCode ?? '';
  const tag = `${err.status ?? ''}${code ? ` ${code}` : ''}`.trim();

  if (code === 'TIMEOUT') return `ElevenLabs did not respond within ${env.TTS_TIMEOUT_MS} ms.${tail}`;
  if (code === 'NETWORK') return `The server could not reach ElevenLabs (network error).${tail}`;
  // ElevenLabs reports an exhausted character quota as 401 quota_exceeded.
  if (/quota/i.test(code)) {
    return `The ElevenLabs account has used up its character quota (${tag}). Wait for the quota to reset or upgrade the plan.${tail}`;
  }
  if (err.status === 401) {
    if (code === 'missing_permissions') {
      return `The ElevenLabs API key does not have the Text to Speech permission (${tag}). Enable it for the key or set a new ELEVENLABS_API_KEY.${tail}`;
    }
    return `ElevenLabs rejected the API key (${tag}). Check ELEVENLABS_API_KEY.${tail}`;
  }
  if (err.status === 402) {
    if (code === 'paid_plan_required') {
      return `The ElevenLabs voice "${voice}" requires a paid plan for API use (402 paid_plan_required). Set ELEVENLABS_VOICE_ID to a voice the account may use, or upgrade the plan.${tail}`;
    }
    return `ElevenLabs requires payment for this request (${tag}). Check the account's subscription and billing.${tail}`;
  }
  if (err.status === 403) {
    if (code === 'detected_unusual_activity') {
      return `ElevenLabs has disabled free-tier API usage for this account (403 detected_unusual_activity). A paid plan is needed.${tail}`;
    }
    return `ElevenLabs refused access (${tag}). The account or API key is not allowed to use this voice or model.${tail}`;
  }
  if (err.status === 404) {
    if (/model/i.test(code) || /model/i.test(err.message)) {
      return `ElevenLabs does not recognise the model "${env.ELEVENLABS_MODEL_ID}" (${tag}). Check ELEVENLABS_MODEL_ID.${tail}`;
    }
    return `ElevenLabs could not find the voice "${voice}" for this account (${tag}). Check ELEVENLABS_VOICE_ID.${tail}`;
  }
  if (err.status === 422) {
    return `ElevenLabs rejected the request as invalid (422). Check ELEVENLABS_MODEL_ID ("${env.ELEVENLABS_MODEL_ID}") and ELEVENLABS_VOICE_ID.${tail}`;
  }
  if (err.status === 429) {
    return code === 'too_many_concurrent_requests'
      ? `Too many simultaneous ElevenLabs requests for this plan (429).${tail}`
      : `ElevenLabs rate limit reached (${tag}).${tail}`;
  }
  if (err.status && err.status >= 500) return `ElevenLabs is having a service problem (${tag}).${tail}`;
  if (code === 'BAD_AUDIO') return `ElevenLabs did not return playable audio.${tail}`;
  return `Voice output is temporarily unavailable.${tail}`;
}

// ---------------------------------------------------------------------------------------------
// Voice test: a real end-to-end check of the configured ElevenLabs account, voice and model.
// ---------------------------------------------------------------------------------------------

export const VOICE_TEST_TEXT = 'Hello, this is your AI interviewer. If you can hear me clearly, voice is working.';

export interface VoiceCheck {
  name: 'api_key' | 'voice' | 'model' | 'synthesis';
  /** null = could not be checked (the key lacks the read permission for it). */
  ok: boolean | null;
  detail: string;
}

export interface VoiceTestResult {
  ok: boolean;
  provider: 'elevenlabs';
  model: string;
  voice: string;
  checks: VoiceCheck[];
  /** Candidate-safe reason when ok is false. */
  reason: string | null;
  audio: { base64: string; contentType: string; bytes: number; latencyMs: number } | null;
}

/** A scoped key without a read permission gets 401 missing_permissions: that check is skipped, not failed. */
function readCheckOutcome(err: unknown): boolean | null {
  return err instanceof TTSError && err.status === 401 && err.providerCode === 'missing_permissions' ? null : false;
}

/**
 * Checks the key (subscription), voice access and model availability through the ElevenLabs
 * read endpoints, then makes one real synthesis request with fixed text. Read checks the key
 * lacks permission for are reported as skipped: only synthesis decides the result.
 */
export async function testVoice(userId: string): Promise<VoiceTestResult> {
  const status = ttsConfigStatus({ ignoreBlock: true });
  const result: VoiceTestResult = { ok: false, provider: 'elevenlabs', model: status.model, voice: status.voice, checks: [], reason: null, audio: null };
  const provider = getTTSProvider();
  if (!status.available || !provider) {
    result.reason = status.reason ?? 'Voice output is not configured.';
    return result;
  }

  const apiKey = env.ELEVENLABS_API_KEY;
  if (apiKey) {
    const read = async <T>(path: string): Promise<T> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        return (await (await elevenLabsFetch(path, { apiKey, signal: controller.signal })).json()) as T;
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      const sub = await read<{ tier?: string; status?: string; character_count?: number; character_limit?: number }>('/v1/user/subscription');
      result.checks.push({
        name: 'api_key',
        ok: true,
        detail: `Valid. Plan "${sub.tier ?? 'unknown'}" (${sub.status ?? 'unknown'}), ${sub.character_count ?? '?'} of ${sub.character_limit ?? '?'} characters used.`,
      });
    } catch (err) {
      const ok = readCheckOutcome(err);
      result.checks.push({ name: 'api_key', ok, detail: ok === null ? 'Key accepted, but it lacks the User read permission, so plan details are unavailable.' : (err as Error).message });
    }
    try {
      const v = await read<{ voice_id: string; name?: string; category?: string }>(`/v1/voices/${encodeURIComponent(status.voice)}`);
      result.checks.push({ name: 'voice', ok: true, detail: `"${v.name ?? v.voice_id}" (${v.category ?? 'unknown category'}) is visible to this account.` });
    } catch (err) {
      const ok = readCheckOutcome(err);
      result.checks.push({ name: 'voice', ok, detail: ok === null ? 'The key lacks the Voices read permission; voice access is checked by synthesis only.' : (err as Error).message });
    }
    try {
      const models = await read<Array<{ model_id: string; name?: string; can_do_text_to_speech?: boolean }>>('/v1/models');
      const m = models.find((x) => x.model_id === status.model);
      result.checks.push(
        m
          ? { name: 'model', ok: m.can_do_text_to_speech !== false, detail: `${m.name ?? m.model_id}${m.can_do_text_to_speech === false ? ' cannot do text to speech' : ' is available'}.` }
          : { name: 'model', ok: false, detail: `"${status.model}" is not in the account's model list.` },
      );
    } catch (err) {
      const ok = readCheckOutcome(err);
      result.checks.push({ name: 'model', ok, detail: ok === null ? 'The key lacks the Models read permission; the model is checked by synthesis only.' : (err as Error).message });
    }
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.TTS_TIMEOUT_MS);
  const usage = (success: boolean, errorCode?: string) =>
    recordUsage({ userId, kind: 'tts', provider: provider.name, operation: 'voice_test', characters: VOICE_TEST_TEXT.length, latencyMs: Date.now() - started, attempts: 1, success, errorCode });
  try {
    const out = await provider.synthesize(VOICE_TEST_TEXT, { signal: controller.signal });
    const latencyMs = Date.now() - started;
    result.audio = { base64: out.audio.toString('base64'), contentType: out.contentType, bytes: out.audio.length, latencyMs };
    result.checks.push({ name: 'synthesis', ok: true, detail: `${out.contentType}, ${(out.audio.length / 1024).toFixed(1)} KB in ${latencyMs} ms.` });
    result.ok = true;
    clearTTSBlocked();
    await usage(true);
  } catch (err) {
    const e = err instanceof TTSError ? err : new TTSError((err as Error).message, true);
    result.reason = ttsFailureReason(e);
    result.checks.push({ name: 'synthesis', ok: false, detail: e.message });
    if (!e.retryable) markTTSBlocked(result.reason);
    logger.warn({ tts: provider.name, status: e.status, code: e.providerCode, err: e.message }, 'voice test failed');
    await usage(false, e.retryable ? 'TTS_TRANSIENT' : 'TTS_FAILED');
  } finally {
    clearTimeout(timer);
  }
  return result;
}
