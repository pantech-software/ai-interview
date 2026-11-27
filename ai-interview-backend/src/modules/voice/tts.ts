/**
 * Text-to-speech. Google Gemini TTS (Gemini Developer API, `generateContent` with an AUDIO
 * response modality) is the only provider. The interview engine never depends on this; the
 * voice service only ever synthesises the stored, authoritative content of an interviewer
 * message. The configured prebuilt voice is always used: there is no fallback voice.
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
    /** Google RPC status, e.g. "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", or "NO_AUDIO". */
    public readonly providerCode?: string,
  ) {
    super(message);
  }
}

/**
 * Last configuration-level TTS failure (bad key, model or voice). While set, voice status
 * reports voice as unavailable with the real reason, so clients stop requesting audio for every
 * message. It expires so a fixed configuration is picked up without a restart.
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
  provider: 'gemini';
  model: string;
  voice: string;
  reason: string | null;
}

/**
 * Explains whether voice output can work. `ignoreBlock`: report configuration only, ignoring a
 * recent provider failure (used when actually synthesising, so a retry really calls Gemini).
 */
export function ttsConfigStatus(opts: { ignoreBlock?: boolean } = {}): TTSStatus {
  const base = { provider: 'gemini' as const, model: env.GEMINI_TTS_MODEL, voice: env.GEMINI_TTS_VOICE };
  const block = opts.ignoreBlock ? null : activeBlock();
  if (providerOverride !== undefined) {
    if (!providerOverride) return { ...base, available: false, reason: 'Voice output is disabled.' };
    return block ? { ...base, available: false, reason: block.reason } : { ...base, available: true, reason: null };
  }
  if (!env.GEMINI_TTS_API_KEY) {
    return {
      ...base,
      available: false,
      reason: 'GEMINI_TTS_API_KEY is not configured on the server. The interview continues in text.',
    };
  }
  if (block) return { ...base, available: false, reason: block.reason };
  return { ...base, available: true, reason: null };
}

// ---------------------------------------------------------------------------------------------
// Audio conversion. Gemini TTS returns raw signed 16-bit little-endian PCM
// (mimeType "audio/L16;codec=pcm;rate=24000"), which browsers cannot play. It is wrapped in a
// RIFF/WAVE header, which every browser's <audio> element plays natively.
// ---------------------------------------------------------------------------------------------

/** Parses "audio/L16;codec=pcm;rate=24000" style MIME parameters. */
function mimeParams(mimeType: string) {
  const [type, ...rest] = mimeType.split(';').map((s) => s.trim());
  const params: Record<string, string> = {};
  for (const p of rest) {
    const [k, v] = p.split('=');
    if (k && v) params[k.trim().toLowerCase()] = v.trim();
  }
  return { type: (type ?? '').toLowerCase(), params };
}

export function pcmToWav(pcm: Buffer, sampleRate: number, channels = 1, bitsPerSample = 16): Buffer {
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // audio format: PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28); // byte rate
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Converts Gemini's inline audio into a browser-playable format, or throws a TTSError. */
export function toPlayableAudio(data: Buffer, mimeType: string): TTSResult {
  const { type, params } = mimeParams(mimeType || 'audio/L16;rate=24000');
  if (type === 'audio/l16' || type === 'audio/pcm') {
    const rate = Number(params.rate ?? 24000);
    const channels = Number(params.channels ?? 1);
    if (!Number.isInteger(rate) || rate <= 0 || !Number.isInteger(channels) || channels <= 0) {
      throw new TTSError(`Gemini returned audio with an unusable format (${mimeType})`, false, undefined, 'BAD_AUDIO');
    }
    if (data.length === 0 || data.length % (2 * channels) !== 0) {
      throw new TTSError(`Gemini returned truncated PCM audio (${data.length} bytes)`, true, undefined, 'BAD_AUDIO');
    }
    return { audio: pcmToWav(data, rate, channels), contentType: 'audio/wav' };
  }
  if (['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/webm'].includes(type)) {
    return { audio: data, contentType: type === 'audio/mp3' ? 'audio/mpeg' : type };
  }
  throw new TTSError(`Gemini returned an unsupported audio format (${mimeType})`, false, undefined, 'BAD_AUDIO');
}

// ---------------------------------------------------------------------------------------------

interface GeminiResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: Array<{ text?: string; inlineData?: { mimeType?: string; data?: string } }> };
  }>;
  promptFeedback?: { blockReason?: string };
}

export class GeminiTTSProvider implements TTSProvider {
  readonly name = 'gemini';
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly voice: string,
    private readonly baseUrl: string = env.GEMINI_TTS_BASE_URL,
  ) {}

  async synthesize(text: string, opts: { signal: AbortSignal }): Promise<TTSResult> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/v1beta/models/${encodeURIComponent(this.model)}:generateContent`, {
        method: 'POST',
        signal: opts.signal,
        // The key goes in a header, never the URL, so it cannot leak into logs.
        headers: { 'x-goog-api-key': this.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
          },
        }),
      });
    } catch (err) {
      throw new TTSError(opts.signal.aborted ? 'TTS request timed out' : `TTS network error: ${(err as Error).message}`, true, undefined, opts.signal.aborted ? 'TIMEOUT' : 'NETWORK');
    }

    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 800);
      let providerCode: string | undefined;
      let message = body;
      try {
        const e = (JSON.parse(body) as { error?: { status?: string; message?: string } }).error;
        providerCode = e?.status;
        if (e?.message) message = e.message;
      } catch {
        /* non-JSON error body */
      }
      throw new TTSError(`Gemini TTS error ${res.status}: ${message}`, res.status === 429 || res.status >= 500, res.status, providerCode);
    }

    let json: GeminiResponse;
    try {
      json = (await res.json()) as GeminiResponse;
    } catch (err) {
      throw new TTSError(opts.signal.aborted ? 'TTS request timed out' : `Gemini TTS returned invalid JSON: ${(err as Error).message}`, true, undefined, opts.signal.aborted ? 'TIMEOUT' : 'BAD_RESPONSE');
    }
    if (json.promptFeedback?.blockReason) {
      throw new TTSError(`Gemini TTS blocked the text (${json.promptFeedback.blockReason})`, false, 200, 'BLOCKED');
    }
    const candidate = json.candidates?.[0];
    const part = candidate?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part?.inlineData?.data) {
      // The TTS models occasionally answer with no audio; that is transient, so it is retried once.
      throw new TTSError(`Gemini TTS returned no audio (finishReason: ${candidate?.finishReason ?? 'none'})`, true, 200, 'NO_AUDIO');
    }
    return toPlayableAudio(Buffer.from(part.inlineData.data, 'base64'), part.inlineData.mimeType ?? '');
  }
}

/** undefined = derive from env; null = disabled; provider = test override. */
let providerOverride: TTSProvider | null | undefined;
let envProvider: TTSProvider | null | undefined;

export function getTTSProvider(): TTSProvider | null {
  if (providerOverride !== undefined) return providerOverride;
  if (envProvider === undefined) {
    envProvider = env.GEMINI_TTS_API_KEY
      ? new GeminiTTSProvider(env.GEMINI_TTS_API_KEY, env.GEMINI_TTS_MODEL, env.GEMINI_TTS_VOICE)
      : null;
  }
  return envProvider;
}

/** Test seam. Pass `undefined` to restore env-derived behaviour. */
export function setTTSProvider(p: TTSProvider | null | undefined) {
  providerOverride = p;
  if (p === undefined) envProvider = undefined;
}
