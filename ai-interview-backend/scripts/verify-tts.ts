/**
 * Live verification of the ElevenLabs TTS integration. Makes REAL ElevenLabs API calls with
 * ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID / ELEVENLABS_MODEL_ID from .env, then:
 *   1. checks the key (subscription/plan), the voice and the model through the read endpoints,
 *   2. synthesises sample interviewer lines, measures latency, validates the MP3,
 *   3. plays the audio in a real headless Chrome/Edge <audio> element and waits for `ended`
 *      (proves the browser decodes and plays it), unless --no-browser is passed.
 *
 *   npm run verify:tts                     # all checks
 *   npm run verify:tts -- --no-browser
 *   npm run verify:tts -- --list-voices    # voices this account can see (no synthesis)
 *
 * The API key is never printed. Output files are written to the OS temp directory.
 * A voice that fails with a non-retryable error (e.g. 402 paid_plan_required) is not retried.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from '../src/config/env.js';
import { ELEVENLABS_OUTPUT_FORMAT, elevenLabsFetch, ElevenLabsTTSProvider, TTSError } from '../src/modules/voice/tts.js';
import { ttsFailureReason } from '../src/modules/voice/voice.service.js';
import { formatVoiceTable, listAccountVoices, listVoicesFailure } from '../src/modules/voice/elevenlabsVoices.js';

const SAMPLES = [
  'Hi, thanks for joining today. To start, could you tell me a little about yourself?',
  'Interesting. Can you walk me through a project where you had to make a difficult technical trade-off, and what you would do differently now?',
];

type AudioFile = { path: string; seconds: number; contentType: string };

function fail(msg: string): never {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

async function read<T>(path: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    return (await (await elevenLabsFetch(path, { apiKey: env.ELEVENLABS_API_KEY!, signal: controller.signal })).json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

const describe = (err: unknown) => (err instanceof TTSError ? `${err.message}` : (err as Error).message);
const noPermission = (err: unknown) => err instanceof TTSError && err.status === 401 && err.providerCode === 'missing_permissions';

/** Key, plan, voice and model checks. Exits on a definitively invalid key. */
async function checkAccount() {
  try {
    const s = await read<{ tier?: string; status?: string; character_count?: number; character_limit?: number; next_character_count_reset_unix?: number }>('/v1/user/subscription');
    const reset = s.next_character_count_reset_unix ? new Date(s.next_character_count_reset_unix * 1000).toISOString() : '?';
    console.log(`✓ API key valid. Plan: ${s.tier} (${s.status}); characters ${s.character_count}/${s.character_limit}, resets ${reset}`);
  } catch (err) {
    if (noPermission(err)) console.log('• API key accepted, but it lacks the User read permission (plan details unavailable).');
    else if (err instanceof TTSError && err.status === 401 && err.providerCode !== 'missing_permissions') fail(`API key rejected: ${describe(err)}`);
    else console.log(`! subscription check failed: ${describe(err)}`);
  }
  try {
    const v = await read<{ voice_id: string; name?: string; category?: string }>(`/v1/voices/${encodeURIComponent(env.ELEVENLABS_VOICE_ID!)}`);
    console.log(`✓ voice ${v.voice_id} "${v.name}" (${v.category}) is visible to this account`);
  } catch (err) {
    console.log(noPermission(err) ? '• key lacks Voices read permission: voice checked by synthesis only' : `! voice lookup failed: ${describe(err)}`);
  }
  try {
    const models = await read<Array<{ model_id: string; name?: string; can_do_text_to_speech?: boolean }>>('/v1/models');
    const m = models.find((x) => x.model_id === env.ELEVENLABS_MODEL_ID);
    if (!m) console.log(`! model ${env.ELEVENLABS_MODEL_ID} is not in the account's model list`);
    else console.log(`✓ model ${m.model_id} "${m.name}" available (text to speech: ${m.can_do_text_to_speech !== false})`);
  } catch (err) {
    console.log(noPermission(err) ? '• key lacks Models read permission: model checked by synthesis only' : `! model lookup failed: ${describe(err)}`);
  }
}

async function listVoices() {
  try {
    const voices = await listAccountVoices(env.ELEVENLABS_API_KEY!);
    console.log(`Voices available to this account (${voices.length}):\n`);
    console.log(formatVoiceTable(voices));
    console.log('\nTo pick, test and save one: npm run voice:select');
  } catch (err) {
    fail(listVoicesFailure(err));
  }
}

function isMp3(buf: Buffer) {
  return buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0);
}

async function synthesizeSamples(outDir: string) {
  const provider = new ElevenLabsTTSProvider(env.ELEVENLABS_API_KEY!, env.ELEVENLABS_VOICE_ID!, env.ELEVENLABS_MODEL_ID);
  const files: AudioFile[] = [];
  for (const [i, text] of SAMPLES.entries()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.TTS_TIMEOUT_MS);
    const started = performance.now();
    try {
      const out = await provider.synthesize(text, { signal: controller.signal });
      const ms = Math.round(performance.now() - started);
      if (out.contentType !== 'audio/mpeg') fail(`Expected audio/mpeg, got ${out.contentType}.`);
      if (!isMp3(out.audio)) fail('Response is labelled audio/mpeg but is not an MP3 stream.');
      // mp3_44100_128 is constant 128 kbps: 16000 bytes per second.
      const seconds = out.audio.length / 16000;
      if (seconds < 1) fail(`Audio is suspiciously short (~${seconds.toFixed(2)} s) for ${text.length} characters.`);
      const path = join(outDir, `sample-${i + 1}.mp3`);
      writeFileSync(path, out.audio);
      files.push({ path, seconds, contentType: out.contentType });
      console.log(`✓ request ${i + 1}: ${text.length} chars → ${out.contentType} (${ELEVENLABS_OUTPUT_FORMAT}), ${(out.audio.length / 1024).toFixed(0)} KB ≈ ${seconds.toFixed(1)} s | latency ${ms} ms`);
      console.log(`  saved ${path}`);
    } catch (err) {
      const e = err instanceof TTSError ? err : new TTSError((err as Error).message, true);
      // Non-retryable (401/402/403/404/422/quota): stop immediately, do not retry the voice.
      fail(`ElevenLabs request ${i + 1} failed after ${Math.round(performance.now() - started)} ms: ${e.message}\n  → ${ttsFailureReason(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return files;
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find((p) => p && existsSync(p));
}

/** Plays each file in a real headless browser <audio> element via the DevTools protocol. */
async function verifyBrowserPlayback(files: AudioFile[]) {
  const browserPath = findBrowser();
  if (!browserPath) fail('No Chrome/Edge found for the playback check (set CHROME_PATH, or pass --no-browser).');

  const { readFileSync } = await import('node:fs');
  const server = createServer((req, res) => {
    const m = /^\/audio\/(\d+)$/.exec(req.url ?? '');
    if (m && files[Number(m[1])]) {
      res.writeHead(200, { 'Content-Type': files[Number(m[1])]!.contentType, 'Access-Control-Allow-Origin': '*' });
      res.end(readFileSync(files[Number(m[1])]!.path));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>tts playback check</title>');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const profile = mkdtempSync(join(tmpdir(), 'tts-chrome-'));
  const chrome = spawn(browserPath, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
    origin,
  ]);
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Browser did not start')), 15000);
      chrome.stderr.on('data', (d: Buffer) => {
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(d.toString());
        if (m) {
          clearTimeout(t);
          resolve(m[1]!);
        }
      });
      chrome.on('exit', () => reject(new Error('Browser exited early')));
    });
    const port = new URL(wsUrl).port;
    let pageWs: string | undefined;
    for (let i = 0; i < 50 && !pageWs; i++) {
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
      pageWs = targets.find((t) => t.type === 'page' && t.url.startsWith(origin))?.webSocketDebuggerUrl;
      if (!pageWs) await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWs) throw new Error('Could not attach to the browser page');

    const ws = new WebSocket(pageWs);
    await new Promise((r, j) => {
      ws.onopen = r;
      ws.onerror = j;
    });
    let id = 0;
    const pending = new Map<number, (v: any) => void>();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)!(msg);
    };
    const send = (method: string, params: object = {}) =>
      new Promise<any>((resolve) => {
        const n = ++id;
        pending.set(n, resolve);
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    const evaluate = (expression: string) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });

    // Load the page from the local server so audio is fetched same-origin, as in the app.
    await send('Page.navigate', { url: `${origin}/` });
    for (let i = 0; i < 50; i++) {
      const r = await evaluate('document.readyState === "complete" && location.origin');
      if (r.result?.result?.value === origin) break;
      await new Promise((res) => setTimeout(res, 100));
    }

    for (const [i, f] of files.entries()) {
      // Same element type and blob-URL path the app uses (fetch → Blob → object URL → <audio>).
      const res = await evaluate(`(async () => {
        const blob = await (await fetch('/audio/${i}')).blob();
        const audio = new Audio(URL.createObjectURL(blob));
        const t0 = performance.now();
        const done = new Promise((resolve, reject) => {
          audio.onended = () => resolve('ended');
          audio.onerror = () => reject(new Error('decode/playback error: ' + (audio.error && audio.error.message || audio.error && audio.error.code)));
          setTimeout(() => reject(new Error('playback did not finish')), ${Math.ceil(f.seconds * 1000) + 15000});
        });
        await audio.play();
        await done;
        return { blobType: blob.type, duration: audio.duration, wallMs: Math.round(performance.now() - t0) };
      })()`);
      if (res.result?.exceptionDetails || res.result?.result?.subtype === 'error' || res.exceptionDetails) {
        throw new Error(`file ${i + 1}: ${JSON.stringify(res.result?.exceptionDetails?.exception?.description ?? res.result)}`);
      }
      const v = res.result.result.value as { blobType: string; duration: number; wallMs: number };
      console.log(`✓ browser playback ${i + 1}: ${v.blobType}, decoded duration ${v.duration.toFixed(2)} s, played to 'ended' in ${v.wallMs} ms`);
    }
    ws.close();
  } finally {
    chrome.kill();
    server.close();
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* browser may still hold files briefly */
    }
  }
}

async function main() {
  console.log(`ElevenLabs TTS: voice=${env.ELEVENLABS_VOICE_ID ?? '(unset)'} model=${env.ELEVENLABS_MODEL_ID} format=${ELEVENLABS_OUTPUT_FORMAT} timeout=${env.TTS_TIMEOUT_MS}ms`);
  if (!env.ELEVENLABS_API_KEY) fail('ELEVENLABS_API_KEY is not set in ai-interview-backend/.env.');
  if (process.argv.includes('--list-voices')) return listVoices();
  if (!env.ELEVENLABS_VOICE_ID) fail('ELEVENLABS_VOICE_ID is not set. Run `npm run verify:tts -- --list-voices` to see the voices this account can access.');
  await checkAccount();
  const outDir = mkdtempSync(join(tmpdir(), 'elevenlabs-tts-'));
  const files = await synthesizeSamples(outDir);
  if (process.argv.includes('--no-browser')) {
    console.log('\n(browser playback check skipped)');
  } else {
    await verifyBrowserPlayback(files);
  }
  console.log('\n✓ ElevenLabs TTS verified.');
}

main().catch((err) => fail((err as Error).message));
