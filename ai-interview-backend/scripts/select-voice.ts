/**
 * Discover, pick, test and save an ElevenLabs voice.
 *
 *   npm run voice:select                    # list voices, choose interactively
 *   npm run voice:select -- --list          # list only
 *   npm run voice:select -- --pick 3        # choose row 3 of the list
 *   npm run voice:select -- --voice <id>    # choose by voice_id (must be in the account's list)
 *   npm run voice:select -- --pick 3 --no-browser
 *
 * Steps: GET /v1/voices with ELEVENLABS_API_KEY → choose a voice from that list → one real
 * synthesis with ELEVENLABS_MODEL_ID (eleven_multilingual_v2) → only if it succeeds, write
 * ELEVENLABS_VOICE_ID to ai-interview-backend/.env → run `verify:tts` (MP3 validation + headless
 * browser playback) against the saved configuration. A voice that fails is NOT saved, and the
 * restriction is explained. The API key is never printed.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { env } from '../src/config/env.js';
import { formatVoiceTable, listAccountVoices, listVoicesFailure, type VoiceInfo } from '../src/modules/voice/elevenlabsVoices.js';
import { ElevenLabsTTSProvider, TTSError } from '../src/modules/voice/tts.js';
import { ttsFailureReason } from '../src/modules/voice/voice.service.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = join(ROOT, '.env');

function fail(msg: string): never {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function choose(voices: VoiceInfo[]): Promise<VoiceInfo> {
  const byId = arg('--voice');
  if (byId) {
    const v = voices.find((x) => x.voiceId === byId);
    if (!v) fail(`Voice "${byId}" is not in this account's voice list. Choose one of the IDs above.`);
    return v;
  }
  let pick = arg('--pick');
  if (!pick) {
    if (!process.stdin.isTTY) fail('No voice chosen. Pass --pick <#> or --voice <voice_id>.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    pick = (await rl.question(`\nChoose a voice [1-${voices.length}]: `)).trim();
    rl.close();
  }
  const n = Number(pick);
  if (!Number.isInteger(n) || n < 1 || n > voices.length) fail(`"${pick}" is not a row number between 1 and ${voices.length}.`);
  return voices[n - 1]!;
}

/** Replaces (or appends) ELEVENLABS_VOICE_ID in .env, leaving every other line untouched. */
function saveVoiceId(voiceId: string) {
  const text = readFileSync(ENV_PATH, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const i = lines.findIndex((l) => /^\s*ELEVENLABS_VOICE_ID\s*=/.test(l));
  if (i >= 0) lines[i] = `ELEVENLABS_VOICE_ID=${voiceId}`;
  else lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, `ELEVENLABS_VOICE_ID=${voiceId}`);
  writeFileSync(ENV_PATH, lines.join(eol));
}

async function main() {
  if (!env.ELEVENLABS_API_KEY) fail('ELEVENLABS_API_KEY is not set in ai-interview-backend/.env.');

  let voices: VoiceInfo[];
  try {
    voices = await listAccountVoices(env.ELEVENLABS_API_KEY);
  } catch (err) {
    fail(listVoicesFailure(err));
  }
  if (!voices.length) fail('The account has no voices available. Add one in ElevenLabs (My Voices) and run this again.');
  console.log(`Voices available to this ElevenLabs account (${voices.length}):\n`);
  console.log(formatVoiceTable(voices));
  if (process.argv.includes('--list')) return;

  const voice = await choose(voices);
  console.log(`\nTesting "${voice.name}" (${voice.voiceId}) with ${env.ELEVENLABS_MODEL_ID}…`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.TTS_TIMEOUT_MS);
  const started = performance.now();
  try {
    const out = await new ElevenLabsTTSProvider(env.ELEVENLABS_API_KEY, voice.voiceId, env.ELEVENLABS_MODEL_ID).synthesize(
      'Hello, I will be your interviewer today. Let us begin.',
      { signal: controller.signal },
    );
    console.log(`✓ generated ${out.contentType}, ${(out.audio.length / 1024).toFixed(1)} KB in ${Math.round(performance.now() - started)} ms`);
  } catch (err) {
    const e = err instanceof TTSError ? err : new TTSError((err as Error).message, true);
    // Restrictions (401/402/403/404/422/quota) are not retried; the voice is not saved.
    const extra =
      e.status === 402
        ? '\n  This voice is listed for the account but cannot be used through the API on its current plan. Pick a different voice.'
        : e.status === 403
          ? '\n  The account or key is not permitted to use this voice/model through the API.'
          : '';
    fail(`ElevenLabs refused "${voice.name}" (${voice.voiceId}): ${e.message}\n  → ${ttsFailureReason(e)}${extra}\n  ELEVENLABS_VOICE_ID was NOT changed.`);
  } finally {
    clearTimeout(timer);
  }

  saveVoiceId(voice.voiceId);
  console.log(`✓ saved ELEVENLABS_VOICE_ID=${voice.voiceId} to ${ENV_PATH}`);
  console.log('  Restart the backend (npm run dev) to use it.\n');

  // Full verification against the saved config, in a fresh process so .env is re-read.
  console.log('Running full verification (MP3 + browser playback)…\n');
  const verify = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'scripts', 'verify-tts.ts'), ...(process.argv.includes('--no-browser') ? ['--no-browser'] : [])], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ELEVENLABS_VOICE_ID: voice.voiceId },
  });
  process.exit(verify.status ?? 1);
}

main().catch((err) => fail((err as Error).message));
