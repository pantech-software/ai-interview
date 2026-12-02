/**
 * ElevenLabs voice discovery (operator tooling). Lists the voices the configured account can
 * see via GET /v1/voices. Used by scripts/select-voice.ts and `verify:tts --list-voices`.
 * The API key is read from the backend env and only ever sent in the xi-api-key header.
 */
import { elevenLabsFetch, TTSError } from './tts.js';

interface RawVoice {
  voice_id: string;
  name?: string;
  category?: string;
  labels?: Record<string, string | undefined>;
  verified_languages?: Array<{ language?: string; locale?: string; accent?: string }>;
  is_owner?: boolean;
}

export interface VoiceInfo {
  voiceId: string;
  name: string;
  category: string;
  gender: string;
  language: string;
  accent: string;
}

/** Best available language description: verified languages, then the language label. */
function languageOf(v: RawVoice): string {
  const verified = [...new Set((v.verified_languages ?? []).map((l) => l.language).filter(Boolean))];
  if (verified.length) return verified.join(', ');
  return v.labels?.language ?? '';
}

export async function listAccountVoices(apiKey: string, timeoutMs = 15000): Promise<VoiceInfo[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await elevenLabsFetch('/v1/voices', { apiKey, signal: controller.signal });
    const body = (await res.json()) as { voices?: RawVoice[] };
    return (body.voices ?? []).map((v) => ({
      voiceId: v.voice_id,
      name: v.name ?? '(unnamed)',
      category: v.category ?? '',
      gender: v.labels?.gender ?? '',
      language: languageOf(v),
      accent: v.labels?.accent ?? '',
    }));
  } finally {
    clearTimeout(timer);
  }
}

/** Explains a voice-listing failure without exposing the key. */
export function listVoicesFailure(err: unknown): string {
  if (!(err instanceof TTSError)) return (err as Error).message;
  if (err.status === 401 && err.providerCode === 'missing_permissions') {
    return 'The API key lacks the "Voices: Read" permission, so voices cannot be listed. Enable it for the key in ElevenLabs → API keys.';
  }
  if (err.status === 401) return `ElevenLabs rejected the API key (${err.providerCode ?? '401'}). Check ELEVENLABS_API_KEY.`;
  return err.message;
}

export function formatVoiceTable(voices: VoiceInfo[]): string {
  const rows = voices.map((v, i) => [String(i + 1), v.name, v.voiceId, v.language || '-', v.gender || '-', v.accent || '-', v.category || '-']);
  const head = ['#', 'Name', 'Voice ID', 'Language', 'Gender', 'Accent', 'Category'];
  const widths = head.map((h, c) => Math.min(40, Math.max(h.length, ...rows.map((r) => r[c]!.length))));
  const line = (r: string[]) => r.map((cell, c) => (cell.length > widths[c]! ? cell.slice(0, widths[c]! - 1) + '…' : cell.padEnd(widths[c]!))).join('  ');
  return [line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}
