/**
 * Text-to-speech. ElevenLabs (`POST /v1/text-to-speech/{voice_id}`) is the only provider. The
 * interview engine never depends on this; the voice service only ever synthesises the stored,
 * authoritative content of an interviewer message. The configured voice is always used: there
 * is no fallback voice and no fallback provider (no other TTS service, no browser speech).
 */
import { env } from '../../config/env.js';

export interface TTSResult {
  audio: Buffer;
  contentType: string;
}

export interface TTSProvider {
  readonly name: string;
  synthesize(text: string, opts: { language?: string; signal: AbortSignal }): Promise<TTSResult>;
}

export class TTSError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly status?: number,
    /**
     * ElevenLabs `detail.status` (e.g. "invalid_api_key", "paid_plan_required", "quota_exceeded",
     * "voice_not_found", "missing_permissions") or a local code: TIMEOUT, NETWORK, BAD_AUDIO.
     */
    public readonly providerCode?: string,
  ) {
    super(message);
  }
}

/**
 * Last configuration-level TTS failure (bad key, restricted voice, plan or quota). While set,
 * voice status reports voice as unavailable with the real reason, so clients stop requesting
 * audio for every message (a voice that needs a paid plan is not retried on every question).
 * It expires so a fixed configuration is picked up without a restart.
 */
const BLOCK_TTL_MS = 10 * 60 * 1000;
let blocked: { reason: string; until: number } | null = null;

export function markTTSBlocked(reason: string) {
  blocked = { reason, until: Date.now() + BLOCK_TTL_MS };
}
export function clearTTSBlocked() {
  blocked = null;
}
function activeBlock() {
  if (blocked && blocked.until <= Date.now()) blocked = null;
  return blocked;
}

export interface TTSStatus {
  available: boolean;
  provider: 'elevenlabs';
  model: string;
  voice: string;
  reason: string | null;
}

/**
 * Explains whether voice output can work. `ignoreBlock`: report configuration only, ignoring a
 * recent provider failure (used for an explicit "Retry voice" / voice test, so it really calls
 * ElevenLabs).
 */
export function ttsConfigStatus(opts: { ignoreBlock?: boolean } = {}): TTSStatus {
  const base = { provider: 'elevenlabs' as const, model: env.ELEVENLABS_MODEL_ID, voice: env.ELEVENLABS_VOICE_ID ?? '' };
  const block = opts.ignoreBlock ? null : activeBlock();
  if (providerOverride !== undefined) {
    if (!providerOverride) return { ...base, available: false, reason: 'Voice output is disabled.' };
    return block ? { ...base, available: false, reason: block.reason } : { ...base, available: true, reason: null };
  }
  const missing = [!env.ELEVENLABS_API_KEY && 'ELEVENLABS_API_KEY', !env.ELEVENLABS_VOICE_ID && 'ELEVENLABS_VOICE_ID'].filter(Boolean);
  if (missing.length) {
    return {
      ...base,
      available: false,
      reason: `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not configured on the server. The interview continues in text.`,
    };
  }
  if (block) return { ...base, available: false, reason: block.reason };
  return { ...base, available: true, reason: null };
}

// ---------------------------------------------------------------------------------------------
// ElevenLabs API
// ---------------------------------------------------------------------------------------------

/** MP3 at 44.1 kHz / 128 kbps: available on every plan (192 kbps needs Creator+), plays in every browser. */
export const ELEVENLABS_OUTPUT_FORMAT = 'mp3_44100_128';

/** Parses an ElevenLabs error body: `{detail: {status, message}}`, `{detail: [{msg}]}` (422) or `{detail: "..."}`. */
export function parseElevenLabsError(body: string): { code?: string; message: string } {
  try {
    const detail = (JSON.parse(body) as { detail?: unknown }).detail;
    if (typeof detail === 'string') return { message: detail };
    if (Array.isArray(detail)) {
      const msgs = detail.map((d) => {
        const o = d as { loc?: unknown[]; msg?: string };
        return `${Array.isArray(o.loc) ? o.loc.join('.') + ': ' : ''}${o.msg ?? JSON.stringify(d)}`;
      });
      return { code: 'validation_error', message: msgs.join('; ') };
    }
    if (detail && typeof detail === 'object') {
      const o = detail as { status?: string; code?: string; message?: string };
      return { code: o.status ?? o.code, message: o.message ?? JSON.stringify(detail) };
    }
  } catch {
    /* non-JSON error body */
  }
  return { message: body || '(empty response body)' };
}

/**
 * Only throttling, server errors, timeouts and network failures are transient. 401/402/403/404/422
 * and quota errors are configuration or account problems: retrying them only wastes requests.
 */
function isRetryable(status: number, code?: string) {
  if (code === 'quota_exceeded') return false;
  return status === 429 || status >= 500;
}

export async function elevenLabsFetch(
  path: string,
  init: { apiKey: string; signal: AbortSignal; method?: string; body?: unknown; baseUrl?: string },
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${init.baseUrl ?? env.ELEVENLABS_BASE_URL}${path}`, {
      method: init.method ?? 'GET',
      signal: init.signal,
      // The key goes in a header, never the URL, so it cannot leak into logs.
      headers: {
        'xi-api-key': init.apiKey,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        Accept: path.startsWith('/v1/text-to-speech') ? 'audio/mpeg' : 'application/json',
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch (err) {
    throw init.signal.aborted
      ? new TTSError('ElevenLabs request timed out', true, undefined, 'TIMEOUT')
      : new TTSError(`ElevenLabs network error: ${(err as Error).message}`, true, undefined, 'NETWORK');
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 800);
    const { code, message } = parseElevenLabsError(body);
    throw new TTSError(`ElevenLabs error ${res.status}${code ? ` (${code})` : ''}: ${message}`, isRetryable(res.status, code), res.status, code);
  }
  return res;
}

export class ElevenLabsTTSProvider implements TTSProvider {
  readonly name = 'elevenlabs';
  constructor(
    private readonly apiKey: string,
    private readonly voiceId: string,
    private readonly modelId: string,
    private readonly baseUrl: string = env.ELEVENLABS_BASE_URL,
  ) {}

  async synthesize(text: string, opts: { signal: AbortSignal }): Promise<TTSResult> {
    const res = await elevenLabsFetch(
      `/v1/text-to-speech/${encodeURIComponent(this.voiceId)}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`,
      { apiKey: this.apiKey, signal: opts.signal, method: 'POST', baseUrl: this.baseUrl, body: { text, model_id: this.modelId } },
    );
    let audio: Buffer;
    try {
      audio = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      throw opts.signal.aborted
        ? new TTSError('ElevenLabs request timed out', true, undefined, 'TIMEOUT')
        : new TTSError(`ElevenLabs audio download failed: ${(err as Error).message}`, true, undefined, 'NETWORK');
    }
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!contentType.startsWith('audio/')) {
      throw new TTSError(`ElevenLabs returned ${contentType || 'no content type'} instead of audio`, false, res.status, 'BAD_AUDIO');
    }
    if (audio.length === 0) throw new TTSError('ElevenLabs returned empty audio', true, res.status, 'BAD_AUDIO');
    return { audio, contentType: contentType === 'audio/mp3' ? 'audio/mpeg' : contentType };
  }
}

/** undefined = derive from env; null = disabled; provider = test override. */
let providerOverride: TTSProvider | null | undefined;
let envProvider: TTSProvider | null | undefined;

export function getTTSProvider(): TTSProvider | null {
  if (providerOverride !== undefined) return providerOverride;
  if (envProvider === undefined) {
    envProvider =
      env.ELEVENLABS_API_KEY && env.ELEVENLABS_VOICE_ID
        ? new ElevenLabsTTSProvider(env.ELEVENLABS_API_KEY, env.ELEVENLABS_VOICE_ID, env.ELEVENLABS_MODEL_ID)
        : null;
  }
  return envProvider;
}

/** Test seam. Pass `undefined` to restore env-derived behaviour. */
export function setTTSProvider(p: TTSProvider | null | undefined) {
  providerOverride = p;
  if (p === undefined) envProvider = undefined;
}
