/**
 * Live verification of the Gemini TTS integration. Makes REAL Gemini Developer API calls with
 * GEMINI_TTS_API_KEY / GEMINI_TTS_MODEL / GEMINI_TTS_VOICE from .env, then:
 *   1. measures end-to-end TTS latency per request,
 *   2. validates the converted WAV (header, sample rate, duration),
 *   3. plays the audio in a real headless Chrome/Edge <audio> element and waits for `ended`
 *      (proves the browser decodes and plays it), unless --no-browser is passed.
 *
 *   npm run verify:tts            # all checks
 *   npm run verify:tts -- --no-browser
 *
 * The API key is never printed. Output WAVs are written to the OS temp directory.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from '../src/config/env.js';
import { GeminiTTSProvider, toPlayableAudio, TTSError } from '../src/modules/voice/tts.js';
import { ttsFailureReason } from '../src/modules/voice/voice.service.js';

const SAMPLES = [
  'Hi, thanks for joining today. To start, could you tell me a little about yourself?',
  'Interesting. Can you walk me through a project where you had to make a difficult technical trade-off, and what you would do differently now?',
];

function fail(msg: string): never {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

function inspectWav(buf: Buffer) {
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') return null;
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  return { channels, sampleRate, bits, dataBytes, seconds: dataBytes / (sampleRate * channels * (bits / 8)) };
}

async function synthesizeSamples(outDir: string) {
  const provider = new GeminiTTSProvider(env.GEMINI_TTS_API_KEY!, env.GEMINI_TTS_MODEL, env.GEMINI_TTS_VOICE);
  const files: { path: string; seconds: number }[] = [];
  for (const [i, text] of SAMPLES.entries()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.TTS_TIMEOUT_MS);
    const started = performance.now();
    try {
      const out = await provider.synthesize(text, { signal: controller.signal });
      const ms = Math.round(performance.now() - started);
      const wav = out.contentType === 'audio/wav' ? inspectWav(out.audio) : null;
      if (out.contentType === 'audio/wav' && !wav) fail('Converted audio is not a valid WAV file.');
      if (wav && wav.seconds < 1) fail(`Audio is suspiciously short (${wav.seconds.toFixed(2)} s) for ${text.length} characters.`);
      const path = join(outDir, `sample-${i + 1}.${out.contentType === 'audio/wav' ? 'wav' : 'bin'}`);
      writeFileSync(path, out.audio);
      files.push({ path, seconds: wav?.seconds ?? 0 });
      console.log(
        `✓ request ${i + 1}: ${text.length} chars → ${out.contentType}, ${(out.audio.length / 1024).toFixed(0)} KB` +
          (wav ? `, ${wav.seconds.toFixed(2)} s @ ${wav.sampleRate} Hz ${wav.bits}-bit ${wav.channels}ch` : '') +
          ` | latency ${ms} ms` +
          (wav ? ` (${(ms / 1000 / wav.seconds).toFixed(2)}× real time)` : ''),
      );
      console.log(`  saved ${path}`);
    } catch (err) {
      const e = err instanceof TTSError ? err : new TTSError((err as Error).message, true);
      fail(`Gemini TTS request ${i + 1} failed after ${Math.round(performance.now() - started)} ms: ${e.message}\n  → ${ttsFailureReason(e)}`);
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
async function verifyBrowserPlayback(files: { path: string; seconds: number }[]) {
  const browserPath = findBrowser();
  if (!browserPath) fail('No Chrome/Edge found for the playback check (set CHROME_PATH, or pass --no-browser).');

  const { readFileSync } = await import('node:fs');
  const server = createServer((req, res) => {
    const m = /^\/audio\/(\d+)$/.exec(req.url ?? '');
    if (m && files[Number(m[1])]) {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Access-Control-Allow-Origin': '*' });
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

/** Browser check only, on a tone converted by the same PCM→WAV code Gemini audio goes through. */
async function selfTest() {
  const rate = 24000;
  const pcm = Buffer.alloc(rate * 2 * 2); // 2 s, 16-bit mono
  for (let i = 0; i < rate * 2; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const out = toPlayableAudio(pcm, 'audio/L16;codec=pcm;rate=24000');
  const path = join(mkdtempSync(join(tmpdir(), 'gemini-tts-')), 'tone.wav');
  writeFileSync(path, out.audio);
  console.log(`self-test: ${out.contentType}, ${inspectWav(out.audio)!.seconds} s → ${path}`);
  await verifyBrowserPlayback([{ path, seconds: 2 }]);
  console.log('\n✓ PCM→WAV conversion plays in a real browser (no Gemini call made).');
}

async function main() {
  if (process.argv.includes('--self-test')) return selfTest();
  console.log(`Gemini TTS: model=${env.GEMINI_TTS_MODEL} voice=${env.GEMINI_TTS_VOICE} timeout=${env.TTS_TIMEOUT_MS}ms`);
  if (!env.GEMINI_TTS_API_KEY) fail('GEMINI_TTS_API_KEY is not set in ai-interview-backend/.env.');
  const outDir = mkdtempSync(join(tmpdir(), 'gemini-tts-'));
  const files = await synthesizeSamples(outDir);
  if (process.argv.includes('--no-browser')) {
    console.log('\n(browser playback check skipped)');
  } else {
    await verifyBrowserPlayback(files);
  }
  console.log('\n✓ Gemini TTS verified.');
}

main().catch((err) => fail((err as Error).message));
