/**
 * Conformance with the platform specification: structured turn records, fixed topic plans,
 * fixed providers/models with no fallback, voice configuration handling, optional images.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { InterviewAnalysis } from '../src/models/InterviewAnalysis.js';
import { InterviewMessage } from '../src/models/InterviewMessage.js';
import { InterviewSession } from '../src/models/InterviewSession.js';
import { User } from '../src/models/User.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { OpenRouterProvider } from '../src/modules/ai/providers/openrouter.js';
import { ProviderError } from '../src/modules/ai/providers/types.js';
import { INTERVIEW_TYPE_INFO } from '../src/modules/engine/catalog.js';
import { openRouterImageGenerator, parseDataUrl, setImageGenerator } from '../src/modules/images/images.service.js';
import { ElevenLabsTTSProvider, setTTSProvider, TTSError, type TTSProvider } from '../src/modules/voice/tts.js';
import { ttsFailureReason, VOICE_TEST_TEXT } from '../src/modules/voice/voice.service.js';
import { analysisJson, answer, api, bearer, createSession, guest, installScript, startSession, startedInterview } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('structured turn record (spec §7)', () => {
  it('persists {analysis, decision, topic, response, isComplete}; response is byte-identical to the message, the API response and the TTS text', async () => {
    installScript({ analyze: () => analysisJson({ action: 'follow_up', followUpFocus: 'their career goal' }) });
    const spoken: string[] = [];
    const tts: TTSProvider = {
      name: 'recording',
      async synthesize(text) {
        spoken.push(text);
        return { audio: Buffer.from('mp3'), contentType: 'audio/mpeg' };
      },
    };
    setTTSProvider(tts);
    const { token, sessionId, first } = await startedInterview();
    const r = await answer(token, sessionId, first.id, 'I want to work on distributed databases.').expect(200);

    const analysis: any = await InterviewAnalysis.findOne({ sessionId }).lean();
    expect(analysis!.turn).toEqual({
      analysis: { relevance: 70, completeness: 60, clarity: 75, missingInformation: ['point B'], needsFollowUp: true },
      decision: 'follow_up',
      topic: 't1',
      response: r.body.interviewerMessage.content,
      isComplete: false,
    });
    const stored: any = await InterviewMessage.findById(r.body.interviewerMessage.id).lean();
    expect(stored!.content).toBe(analysis!.turn!.response);
    expect(analysis!.replyMessageId!.toString()).toBe(r.body.interviewerMessage.id);

    // The session read endpoint returns the same text.
    const state = await api().get(`/api/v1/interviews/sessions/${sessionId}`).set(bearer(token)).expect(200);
    expect(state.body.messages.at(-1).content).toBe(stored!.content);

    // And TTS voices exactly that stored text.
    await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: r.body.interviewerMessage.id }).expect(200);
    expect(spoken).toEqual([stored!.content]);

    // Internal analysis never leaks to the candidate-facing API.
    expect(JSON.stringify(r.body)).not.toMatch(/needsFollowUp|missingInformation|rationale|understanding/);
    expect(JSON.stringify(state.body)).not.toMatch(/needsFollowUp|missingInformation|rationale|understanding/);
  });

  it('marks the closing turn isComplete=true with no topic', async () => {
    installScript();
    const { token, sessionId, first } = await startedInterview({ maxQuestions: 3 });
    let pending = first.id;
    let last: any;
    // Answer until the interview closes (coverage or question limit, whichever comes first).
    for (let i = 0; i < 3 && pending; i++) {
      last = (await answer(token, sessionId, pending, `Answer number ${i} with some detail.`).expect(200)).body;
      pending = last.session.pendingQuestionMessageId;
    }
    expect(last.completed).toBe(true);
    const closing: any = await InterviewAnalysis.findOne({ sessionId }).sort({ questionNumber: -1, createdAt: -1 }).lean();
    expect(closing!.turn).toMatchObject({ decision: 'close', topic: null, isComplete: true, response: last.interviewerMessage.content });
  });
});

describe('interview types and topic plans', () => {
  it('university admission covers the required topics without an LLM planning call, starting with a personal introduction', async () => {
    const llm = installScript();
    const { session, first } = await startedInterview({ interviewType: 'university_admission', subject: 'MSc Data Science', targetOrganization: 'University of Example' } as any);
    expect(llm.calls.map((c) => c.operation)).toEqual(['opening']);
    expect(session.coverage.map((t: any) => t.id)).toEqual([
      'personal_introduction',
      'academic_background',
      'course_motivation',
      'subject_understanding',
      'university_selection',
      'country_selection',
      'career_goals',
      'financial_preparedness',
    ]);
    expect(first.topicId).toBe('personal_introduction');
    expect(llm.calls[0]!.ctx.interview).toMatchObject({ targetOrganization: 'University of Example', subject: 'MSc Data Science' });
  });

  it('lets the AI change the topic order (suggested pending topic is honoured)', async () => {
    installScript({ analyze: () => analysisJson({ action: 'move_on', nextTopicId: 'career_goals' }) });
    const { token, sessionId, first } = await startedInterview({ interviewType: 'university_admission', subject: 'MBA' } as any);
    const r = await answer(token, sessionId, first.id, 'I am an engineer who wants to move into management.').expect(200);
    expect(r.body.interviewerMessage.topicId).toBe('career_goals');
    expect(r.body.session.currentTopicId).toBe('career_goals');
  });

  it('visa interviews use the fixed consular topic set', async () => {
    const llm = installScript();
    const { session } = await startedInterview({ interviewType: 'visa', subject: 'Student visa' } as any);
    expect(llm.calls.map((c) => c.operation)).toEqual(['opening']);
    expect(session.coverage.map((t: any) => t.id)).toEqual(INTERVIEW_TYPE_INFO.visa.fixedTopics!.map((t) => t.id));
  });

  it('job interviews pass the role and company into planning', async () => {
    const llm = installScript();
    await startedInterview({ interviewType: 'job', subject: 'Product management', targetOrganization: 'Acme', role: 'Senior PM' } as any);
    const plan = llm.calls.find((c) => c.operation === 'plan')!;
    expect(plan.ctx.interview).toMatchObject({ targetOrganization: 'Acme', role: 'Senior PM' });
  });

  it('session exposes the configuration, current topic and message count', async () => {
    installScript();
    const { token, sessionId, first } = await startedInterview();
    const r = await answer(token, sessionId, first.id, 'An answer.').expect(200);
    expect(r.body.session).toMatchObject({
      currentTopicId: expect.any(String),
      messageCount: 3,
      config: { interviewType: 'technical', targetOrganization: 'Example Corp', role: 'Backend engineer', mode: 'text', language: 'en' },
    });
  });
});

describe('LLM provider and model (spec §1)', () => {
  it('uses OPENROUTER_MODEL (google/gemini-3.8-flash) for every interview and evaluation call', async () => {
    expect(env.OPENROUTER_MODEL).toBe('google/gemini-3.8-flash');
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview({ maxQuestions: 3 });
    let pending = first.id;
    for (let i = 0; i < 3 && pending; i++) {
      const b = (await answer(token, sessionId, pending, `Answer ${i}`).expect(200)).body;
      pending = b.session.pendingQuestionMessageId;
    }
    const { waitForEvaluations } = await import('../src/modules/evaluation/evaluation.service.js');
    await waitForEvaluations();
    const ops = new Set(llm.calls.map((c) => c.operation));
    // One call per answer ("respond", which also writes the closing); evaluation stays separate.
    expect([...ops].sort()).toEqual(['evaluate', 'opening', 'plan', 'respond']);
    expect(new Set(llm.calls.map((c) => c.model))).toEqual(new Set(['google/gemini-3.8-flash']));
  });

  it('does not fall back to another model when the provider fails: same model retried, then a clear retryable error', async () => {
    const llm = installScript({
      opening: () => {
        throw new ProviderError('upstream down', 'server', 503);
      },
    });
    const token = await guest();
    const session = await createSession(token);
    const res = await startSession(token, session.id).expect(502);
    expect(res.body.error).toMatchObject({ code: 'AI_PROVIDER_ERROR', retryable: true });
    const openings = llm.calls.filter((c) => c.operation === 'opening');
    expect(openings.length).toBe(env.LLM_MAX_RETRIES + 1);
    expect(new Set(openings.map((c) => c.model))).toEqual(new Set(['google/gemini-3.8-flash']));
    expect(await InterviewSession.findById(session.id)).toMatchObject({ status: 'created', questionCount: 0 });
  });

  it('OpenRouter provider sends the configured model, app name and site URL, and reports a clear error without a key', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ model: 'google/gemini-3.8-flash', choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const p = new OpenRouterProvider({ apiKey: 'sk-test', baseUrl: 'https://openrouter.ai/api/v1', appUrl: 'http://localhost:3001', appName: 'Portalae AI Interviewer' });
    const out = await p.chat({ operation: 'x', model: 'google/gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }], json: true, signal: new AbortController().signal });
    expect(out).toMatchObject({ content: '{"ok":true}', usage: { totalTokens: 7 } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const headers = init.headers as Record<string, string>;
    expect(headers).toMatchObject({ Authorization: 'Bearer sk-test', 'HTTP-Referer': 'http://localhost:3001', 'X-Title': 'Portalae AI Interviewer' });
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'google/gemini-3.8-flash', response_format: { type: 'json_object' } });

    const noKey = new OpenRouterProvider({ apiKey: undefined, baseUrl: 'https://openrouter.ai/api/v1', appUrl: 'x' });
    await expect(noKey.chat({ operation: 'x', model: 'm', messages: [], signal: new AbortController().signal })).rejects.toMatchObject({ kind: 'not_configured' });
  });
});

describe('ElevenLabs TTS voice configuration (spec §9)', () => {
  it('reports missing ElevenLabs credentials clearly and keeps the text interview available', async () => {
    // Test env has no ElevenLabs key or voice: derive status from env.
    setTTSProvider(undefined);
    installScript();
    const { token, sessionId, first } = await startedInterview();
    const status = await api().get('/api/v1/voice/status').set(bearer(token)).expect(200);
    expect(status.body.tts).toMatchObject({ available: false, provider: 'elevenlabs', model: 'eleven_multilingual_v2' });
    expect(status.body.tts.reason).toMatch(/ELEVENLABS_API_KEY/);
    expect(status.body.stt).toEqual({ provider: 'browser', serverAvailable: false });

    const tts = await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id }).expect(503);
    expect(tts.body.error.code).toBe('TTS_NOT_CONFIGURED');
    const test = await api().post('/api/v1/voice/test').set(bearer(token)).expect(200);
    expect(test.body).toMatchObject({ ok: false, provider: 'elevenlabs', audio: null });
    expect(test.body.reason).toMatch(/ELEVENLABS_API_KEY/);
    await answer(token, sessionId, first.id, 'Text answers still work.').expect(200);
  });

  it('defaults to the eleven_multilingual_v2 model', () => {
    expect(env.ELEVENLABS_MODEL_ID).toBe('eleven_multilingual_v2');
  });

  it('ElevenLabs provider posts the exact text and model to the configured voice, key in a header, MP3 out', async () => {
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]);
    const fetchMock = vi.fn(async () => new Response(mp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await new ElevenLabsTTSProvider('el-key', 'voice123', 'eleven_multilingual_v2', 'https://el.test').synthesize('Hello there', { signal: new AbortController().signal });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://el.test/v1/text-to-speech/voice123?output_format=mp3_44100_128');
    expect(url).not.toContain('el-key');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['xi-api-key']).toBe('el-key');
    expect(JSON.parse(init.body as string)).toEqual({ text: 'Hello there', model_id: 'eleven_multilingual_v2' });
    expect(out.contentType).toBe('audio/mpeg');
    expect(out.audio.equals(mp3)).toBe(true);
  });

  it('maps ElevenLabs errors: 401/402/403/404/422/quota are permanent; 429, 5xx and network are retryable', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const p = new ElevenLabsTTSProvider('bad', 'v', 'eleven_multilingual_v2', 'https://el.test');
    const signal = new AbortController().signal;
    const err = (status: number, detail: unknown) => Response.json({ detail }, { status });

    fetchMock.mockResolvedValueOnce(err(401, { status: 'invalid_api_key', message: 'Invalid API key' }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 401, retryable: false, providerCode: 'invalid_api_key' });
    fetchMock.mockResolvedValueOnce(err(401, { status: 'quota_exceeded', message: 'This request exceeds your quota' }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 401, retryable: false, providerCode: 'quota_exceeded' });
    fetchMock.mockResolvedValueOnce(err(402, { status: 'paid_plan_required', message: 'Free users cannot use library voices via the API' }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 402, retryable: false, providerCode: 'paid_plan_required' });
    fetchMock.mockResolvedValueOnce(err(403, { status: 'detected_unusual_activity', message: 'Unusual activity' }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 403, retryable: false });
    fetchMock.mockResolvedValueOnce(err(404, { status: 'voice_not_found', message: 'Voice not found' }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 404, retryable: false });
    fetchMock.mockResolvedValueOnce(err(422, [{ loc: ['body', 'model_id'], msg: 'invalid model' }]));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 422, retryable: false, providerCode: 'validation_error' });
    fetchMock.mockResolvedValueOnce(err(429, { status: 'too_many_concurrent_requests', message: 'busy' }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 429, retryable: true });
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 503 }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ status: 503, retryable: true });
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ retryable: true, providerCode: 'NETWORK' });
    fetchMock.mockResolvedValueOnce(Response.json({ not: 'audio' }));
    await expect(p.synthesize('x', { signal })).rejects.toMatchObject({ retryable: false, providerCode: 'BAD_AUDIO' });
  });

  it('explains each failure class separately', () => {
    const r = (status: number | undefined, code?: string) => ttsFailureReason(new TTSError('e', false, status, code));
    expect(r(401, 'invalid_api_key')).toMatch(/rejected the API key/);
    expect(r(401, 'missing_permissions')).toMatch(/Text to Speech permission/);
    expect(r(401, 'quota_exceeded')).toMatch(/character quota/);
    expect(r(402, 'paid_plan_required')).toMatch(/requires a paid plan/);
    expect(r(403, 'detected_unusual_activity')).toMatch(/disabled free-tier/);
    expect(r(404, 'voice_not_found')).toMatch(/ELEVENLABS_VOICE_ID/);
    expect(r(422, 'validation_error')).toMatch(/invalid \(422\)/);
    expect(r(429, 'too_many_concurrent_requests')).toMatch(/simultaneous/);
    expect(r(undefined, 'NETWORK')).toMatch(/could not reach ElevenLabs/);
    expect(r(undefined, 'TIMEOUT')).toMatch(/did not respond within/);
  });

  it('voice test endpoint synthesises fixed text and returns playable audio, never the key', async () => {
    installScript();
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(32, 2)]);
    const seen: string[] = [];
    setTTSProvider({
      name: 'elevenlabs',
      async synthesize(text) {
        seen.push(text);
        return { audio: mp3, contentType: 'audio/mpeg' };
      },
    });
    const { token } = await startedInterview();
    const r = await api().post('/api/v1/voice/test').set(bearer(token)).expect(200);
    expect(r.body).toMatchObject({ ok: true, provider: 'elevenlabs', reason: null, audio: { contentType: 'audio/mpeg', bytes: mp3.length } });
    expect(Buffer.from(r.body.audio.base64, 'base64').equals(mp3)).toBe(true);
    expect(r.body.checks.find((c: { name: string }) => c.name === 'synthesis').ok).toBe(true);
    expect(seen).toEqual([VOICE_TEST_TEXT]);
    expect(JSON.stringify(r.body)).not.toMatch(/xi-api-key/i);
  });

  it('concurrent TTS requests for the same message share one provider call (duplicate audio prevention)', async () => {
    installScript();
    let calls = 0;
    setTTSProvider({
      name: 'slow',
      async synthesize() {
        calls++;
        await new Promise((r) => setTimeout(r, 100));
        return { audio: Buffer.from('mp3'), contentType: 'audio/mpeg' };
      },
    });
    const { token, sessionId, first } = await startedInterview();
    const reqs = await Promise.all(
      Array.from({ length: 4 }, () => api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id })),
    );
    expect(reqs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(calls).toBe(1);
    expect(await UsageLog.countDocuments({ kind: 'tts' })).toBe(1);
  });

  it('server-side transcription reports STT_NOT_CONFIGURED (browser speech recognition is used)', async () => {
    const token = await guest();
    const res = await api().post('/api/v1/voice/transcribe').set(bearer(token)).set('Content-Type', 'audio/webm').send(Buffer.from('abc')).expect(501);
    expect(res.body.error.code).toBe('STT_NOT_CONFIGURED');
  });

  it('validates TTS requests', async () => {
    const token = await guest();
    await api().post('/api/v1/voice/tts').set(bearer(token)).send({ text: 'say anything' }).expect(400);
  });
});

describe('optional image generation (spec §10)', () => {
  it('is disabled by default and never required for interviews', async () => {
    const token = await guest();
    const status = await api().get('/api/v1/images/status').set(bearer(token)).expect(200);
    expect(status.body).toEqual({ enabled: false, model: 'google/gemini-2.5-flash-image' });
    const res = await api().post('/api/v1/images/avatar').set(bearer(token)).send({}).expect(503);
    expect(res.body.error.code).toBe('IMAGE_GENERATION_DISABLED');
  });

  it('when enabled, stores the generated avatar, serves it, and records usage', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
    setImageGenerator(async (prompt) => {
      expect(prompt).toMatch(/interviewer/);
      return { image: { data: png, contentType: 'image/png' }, usage: { promptTokens: 10, completionTokens: 1290 } };
    }, true);
    const token = await guest();
    await api().post('/api/v1/images/avatar').set(bearer(token)).send({ style: 'watercolour' }).expect(201);
    const me = await api().get('/api/v1/users/me').set(bearer(token)).expect(200);
    expect(me.body.user.hasAvatar).toBe(true);
    expect(JSON.stringify(me.body)).not.toContain('avatarImage');
    const img = await api().get('/api/v1/images/avatar').set(bearer(token)).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    }).expect(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(img.body, png)).toBe(0);
    expect(await UsageLog.findOne({ kind: 'image' })).toMatchObject({ success: true, model: 'google/gemini-2.5-flash-image' });

    await api().delete('/api/v1/images/avatar').set(bearer(token)).expect(204);
    await api().get('/api/v1/images/avatar').set(bearer(token)).expect(404);
    expect((await User.findOne({ isGuest: true }))!.avatarUpdatedAt).toBeNull();
  });

  it('parses OpenRouter image responses (modalities image+text, base64 data URL)', async () => {
    (env as any).OPENROUTER_API_KEY = 'sk-test';
    try {
      const b64 = Buffer.from('fakepng').toString('base64');
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '', images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }] } }] }), { status: 200 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const out = await openRouterImageGenerator('a prompt', new AbortController().signal);
      expect(out.image.contentType).toBe('image/png');
      expect(out.image.data.toString()).toBe('fakepng');
      const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
      expect(body).toMatchObject({ model: 'google/gemini-2.5-flash-image', modalities: ['image', 'text'] });

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'no image, sorry' } }] }), { status: 200 }));
      await expect(openRouterImageGenerator('p', new AbortController().signal)).rejects.toMatchObject({ code: 'AI_OUTPUT_INVALID' });
    } finally {
      (env as any).OPENROUTER_API_KEY = undefined;
    }
    expect(parseDataUrl('not a data url')).toBeNull();
  });
});

describe('usage tracking', () => {
  it('GET /usage summarises tokens, calls and failures per operation', async () => {
    installScript();
    const { token, sessionId, first } = await startedInterview();
    await answer(token, sessionId, first.id, 'An answer.').expect(200);
    const { body } = await api().get('/api/v1/usage').set(bearer(token)).expect(200);
    expect(body.usage.totals).toMatchObject({ calls: 3, failures: 0, promptTokens: 300, completionTokens: 150, totalTokens: 450 });
    expect(body.usage.byOperation.map((o: any) => o.operation).sort()).toEqual(['opening', 'plan', 'respond']);
  });
});
