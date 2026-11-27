import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import { app as testApp } from './helpers.js';
import { initSocket } from '../src/realtime/socket.js';
import { setTTSProvider, TTSError, type TTSProvider } from '../src/modules/voice/tts.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { answer, api, bearer, guest, installScript, startedInterview } from './helpers.js';

class RecordingTTS implements TTSProvider {
  readonly name = 'recording';
  texts: string[] = [];
  fail: TTSError | null = null;
  async synthesize(text: string) {
    this.texts.push(text);
    if (this.fail) throw this.fail;
    return { audio: Buffer.from('ID3-fake-mp3'), contentType: 'audio/mpeg' };
  }
}

describe('voice output (TTS)', () => {
  it('synthesises exactly the stored interviewer message and caches it', async () => {
    installScript();
    const tts = new RecordingTTS();
    setTTSProvider(tts);
    const { token, sessionId, first } = await startedInterview();
    const res = await api()
      .post('/api/v1/voice/tts').send({ sessionId: sessionId, messageId: first.id })
      .set(bearer(token))
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toBe('audio/mpeg');
    expect(res.body.toString()).toBe('ID3-fake-mp3');
    expect(tts.texts).toEqual([first.content]);

    await api().post('/api/v1/voice/tts').send({ sessionId: sessionId, messageId: first.id }).set(bearer(token)).expect(200);
    expect(tts.texts).toHaveLength(1); // cached
    expect(await UsageLog.findOne({ kind: 'tts', success: true })).toMatchObject({ characters: first.content.length });
  });

  it('only voices interviewer messages', async () => {
    installScript();
    setTTSProvider(new RecordingTTS());
    const { token, sessionId, first } = await startedInterview();
    const r = await answer(token, sessionId, first.id, 'My answer').expect(200);
    await api().post('/api/v1/voice/tts').send({ sessionId: sessionId, messageId: r.body.answer.id }).set(bearer(token)).expect(404);
  });

  it('returns 503 TTS_UNAVAILABLE when the provider fails, without affecting the interview', async () => {
    installScript();
    const tts = new RecordingTTS();
    tts.fail = new TTSError('quota exceeded', false);
    setTTSProvider(tts);
    const { token, sessionId, first } = await startedInterview();
    const res = await api().post('/api/v1/voice/tts').send({ sessionId: sessionId, messageId: first.id }).set(bearer(token)).expect(503);
    expect(res.body.error.code).toBe('TTS_UNAVAILABLE');
    await answer(token, sessionId, first.id, 'Still works in text').expect(200);
  });

  it('returns 503 when voice output is disabled', async () => {
    installScript();
    setTTSProvider(null);
    const { token, sessionId, first } = await startedInterview();
    await api().post('/api/v1/voice/tts').send({ sessionId: sessionId, messageId: first.id }).set(bearer(token)).expect(503);
  });

  it('accepts voice transcripts and records the input mode', async () => {
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview();
    const r = await answer(token, sessionId, first.id, 'um so raft uses   randomized timeouts', undefined, 'voice').expect(200);
    expect(r.body.answer.inputMode).toBe('voice');
    expect(llm.calls.find((c) => c.operation === 'respond')!.ctx.latestAnswer).toEqual({
      inputMode: 'voice',
      text: 'um so raft uses randomized timeouts',
    });
  });
});

describe('realtime (Socket.IO)', () => {
  let server: Server | null = null;
  let close: (() => Promise<void>) | null = null;
  const sockets: Socket[] = [];

  afterEach(async () => {
    sockets.forEach((s) => s.disconnect());
    sockets.length = 0;
    await close?.();
    server?.close();
    server = null;
  });

  async function boot() {
    server = createServer(testApp);
    ({ close } = initSocket(server, { corsOrigins: ['http://localhost:3000'] }));
    await new Promise<void>((r) => server!.listen(0, r));
    return `http://localhost:${(server!.address() as AddressInfo).port}`;
  }

  function client(url: string, token: string | null) {
    const s = connect(url, { auth: token ? { token } : {}, transports: ['websocket'], reconnection: false });
    sockets.push(s);
    return s;
  }

  it('rejects unauthenticated connections', async () => {
    const url = await boot();
    const s = client(url, null);
    const err = await new Promise<Error>((resolve) => s.on('connect_error', resolve));
    expect(err.message).toBe('UNAUTHORIZED');
  });

  it('only lets owners join a session room and pushes authoritative messages', async () => {
    installScript();
    const url = await boot();
    const { token, sessionId, first } = await startedInterview();
    const intruder = client(url, await guest());
    const denied = await intruder.emitWithAck('session:join', { sessionId });
    expect(denied).toEqual({ ok: false, error: 'NOT_FOUND' });

    const owner = client(url, token);
    expect(await owner.emitWithAck('session:join', { sessionId })).toEqual({ ok: true });

    const received: any[] = [];
    const stages: string[] = [];
    owner.on('session:message', (p) => received.push(p.message));
    owner.on('session:processing', (p) => stages.push(p.stage));
    let intruderGot = 0;
    intruder.on('session:message', () => intruderGot++);

    const res = await answer(token, sessionId, first.id, 'An answer over REST').expect(200);
    await new Promise((r) => setTimeout(r, 200));

    const ids = received.map((m) => m.id);
    expect(ids).toContain(res.body.answer.id);
    expect(ids).toContain(res.body.interviewerMessage.id);
    const pushed = received.find((m) => m.id === res.body.interviewerMessage.id);
    expect(pushed.content).toBe(res.body.interviewerMessage.content);
    // Single per-answer call: "generating" is only emitted when the policy forces a regeneration.
    expect(stages).toEqual(expect.arrayContaining(['analyzing', 'idle']));
    expect(intruderGot).toBe(0);
  });
});
