/**
 * Single per-answer LLM call ("respond"): analysis + decision + reply in one request,
 * policy authority and fallback, latency settings, and clear TTS failure reporting.
 */
import { describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { InterviewMessage } from '../src/models/InterviewMessage.js';
import { InterviewSession } from '../src/models/InterviewSession.js';
import { generateStructured } from '../src/modules/ai/llmClient.js';
import { setLLMProvider } from '../src/modules/ai/providers/index.js';
import type { ChatRequest, ChatResponse, LLMProvider } from '../src/modules/ai/providers/types.js';
import { OpenRouterProvider } from '../src/modules/ai/providers/openrouter.js';
import { allowedReplyActions } from '../src/modules/engine/policy.js';
import type { RespondCtx } from '../src/modules/engine/prompts.js';
import { validateRespond } from '../src/modules/engine/responder.js';
import { RespondSchema } from '../src/modules/engine/schemas.js';
import { setTTSProvider, TTSError, type TTSProvider } from '../src/modules/voice/tts.js';
import { answer, analysisJson, api, bearer, installScript, startedInterview } from './helpers.js';
import { z } from 'zod';
import { vi } from 'vitest';

const baseCtx = (over: Partial<RespondCtx> = {}): RespondCtx =>
  ({
    interview: {} as RespondCtx['interview'],
    plan: [],
    currentTopic: { id: 't1', title: 'T1', description: '' },
    question: { number: 1, kind: 'question', text: 'How does leader election work in a Raft cluster?' },
    answer: 'Randomised timeouts.',
    inputMode: 'voice',
    topicHistory: [],
    earlierTranscript: [],
    questionsAsked: 1,
    maxQuestions: 6,
    minutesRemaining: 10,
    followUpsOnCurrentTopic: 0,
    maxFollowUpsPerTopic: 2,
    difficultyLevel: 3,
    allowedActions: ['clarify', 'follow_up', 'next_topic', 'close'],
    nextTopicOptions: [{ id: 't2', title: 'T2', description: '' }],
    previousQuestions: ['How does leader election work in a Raft cluster?'],
    nextQuestionNumber: 2,
    difficultyDescription: 'intermediate',
    ...over,
  }) as RespondCtx;

const out = (reply: Record<string, unknown>, a: Parameters<typeof analysisJson>[0] = {}) =>
  RespondSchema.parse({ analysis: analysisJson(a), reply });

describe('validateRespond (semantic checks that trigger a repair re-prompt)', () => {
  it('accepts a well-formed follow-up and next-topic reply', () => {
    const q = 'Why are randomised timeouts needed to avoid split votes?';
    expect(validateRespond(out({ action: 'follow_up', topicId: 't1', message: `I see. ${q}`, question: q }, { action: 'follow_up' }), baseCtx())).toBeNull();
    const q2 = 'How would you shard a user table to avoid hot partitions?';
    expect(validateRespond(out({ action: 'next_topic', topicId: 't2', message: `Thanks. ${q2}`, question: q2 }), baseCtx())).toBeNull();
  });

  it('rejects actions that are not allowed, unknown topics, and missing focus', () => {
    const q = 'Why are randomised timeouts needed to avoid split votes?';
    expect(validateRespond(out({ action: 'follow_up', topicId: 't1', message: `Ok. ${q}`, question: q }, { action: 'follow_up' }), baseCtx({ allowedActions: ['next_topic', 'close'] }))).toMatch(/not allowed/);
    expect(validateRespond(out({ action: 'next_topic', topicId: 'nope', message: `Ok. ${q}`, question: q }), baseCtx())).toMatch(/topicId must be one of/);
    const noFocus = out({ action: 'follow_up', topicId: 't1', message: `Ok. ${q}`, question: q }, { action: 'move_on' });
    expect(validateRespond(noFocus, baseCtx())).toMatch(/followUpFocus is required/);
  });

  it('enforces intent consistency: stop → close, clarification → clarify, clarify only when asked', () => {
    const q = 'Why are randomised timeouts needed to avoid split votes?';
    expect(validateRespond(out({ action: 'next_topic', topicId: 't2', message: `Ok. ${q}`, question: q }, { candidateIntent: 'stop_request' }), baseCtx())).toMatch(/must be "close"/);
    expect(validateRespond(out({ action: 'next_topic', topicId: 't2', message: `Ok. ${q}`, question: q }, { candidateIntent: 'clarification_request' }), baseCtx())).toMatch(/must be "clarify"/);
    expect(validateRespond(out({ action: 'clarify', topicId: 't1', message: `Sure. ${q}`, question: q }), baseCtx())).toMatch(/only allowed when/);
  });

  it('rejects a closing that asks a question, a missing question, and repeated questions', () => {
    expect(validateRespond(out({ action: 'close', message: 'Thanks! Any questions for me?' }), baseCtx())).toMatch(/must not ask/);
    expect(validateRespond(out({ action: 'next_topic', topicId: 't2', message: 'Thanks.' }), baseCtx())).toMatch(/question" is required/);
    const repeat = 'How does leader election work in a Raft cluster?';
    expect(validateRespond(out({ action: 'next_topic', topicId: 't2', message: `Next. ${repeat}`, question: repeat }), baseCtx())).toMatch(/repeats a previously asked question/);
  });
});

describe('allowedReplyActions (hard limits applied before the call)', () => {
  const state = {
    questionCount: 2,
    maxQuestions: 6,
    now: new Date('2026-01-01T10:00:00Z'),
    endsAt: new Date('2026-01-01T10:10:00Z'),
    plan: [
      { id: 't1', title: 'A', priority: 1, status: 'in_progress' as const, questionsAsked: 1, followUpsAsked: 0 },
      { id: 't2', title: 'B', priority: 1, status: 'pending' as const, questionsAsked: 0, followUpsAsked: 0 },
    ],
    currentTopicId: 't1',
    consecutiveNonAnswers: 0,
    clarificationsOnCurrentQuestion: 0,
    maxFollowUpsPerTopic: 2,
  };
  it('offers every action mid-interview', () => {
    expect(allowedReplyActions(state)).toEqual(['clarify', 'follow_up', 'next_topic', 'close']);
  });
  it('only allows close (or clarify) once the question limit or time is reached', () => {
    expect(allowedReplyActions({ ...state, questionCount: 6 })).toEqual(['clarify', 'close']);
    expect(allowedReplyActions({ ...state, now: new Date('2026-01-01T10:09:30Z') })).toEqual(['clarify', 'close']);
  });
  it('drops follow-up at the cap, next_topic without pending topics, and clarify after one clarification', () => {
    const capped = { ...state, plan: [{ ...state.plan[0]!, followUpsAsked: 2 }, state.plan[1]!] };
    expect(allowedReplyActions(capped)).not.toContain('follow_up');
    expect(allowedReplyActions({ ...state, plan: [state.plan[0]!] })).not.toContain('next_topic');
    expect(allowedReplyActions({ ...state, clarificationsOnCurrentQuestion: 1 })).not.toContain('clarify');
  });
});

describe('one LLM call per answer', () => {
  it('saves the answer once and commits the reply from a single "respond" call', async () => {
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview();
    const before = llm.calls.length;
    const res = await answer(token, sessionId, first.id, 'Raft elects a leader with randomised timeouts and majority votes.').expect(200);
    expect(llm.calls.slice(before).map((c) => c.operation)).toEqual(['respond']);
    expect(res.body.interviewerMessage.kind).toBe('question');
    expect(await InterviewMessage.countDocuments({ sessionId, role: 'candidate' })).toBe(1);
    expect(await InterviewMessage.countDocuments({ sessionId, role: 'interviewer' })).toBe(2);
    expect((await InterviewSession.findById(sessionId))!.questionCount).toBe(2);
  });

  it('falls back to a separate generation call when the policy overrides the model', async () => {
    // First non-answer: the same question is re-asked (no question consumed). Second non-answer:
    // the model still proposes a follow-up, but policy moves on after two non-answers.
    const llm = installScript({ analyze: () => analysisJson({ action: 'follow_up', quality: 'no_answer' }) });
    const { token, sessionId, first } = await startedInterview({ maxQuestions: 10 });
    const r1 = await answer(token, sessionId, first.id, 'hello hi').expect(200);
    expect(r1.body.interviewerMessage).toMatchObject({ kind: 'question', questionNumber: 1 });
    expect(r1.body.session.questionCount).toBe(1);
    const before = llm.calls.length;
    const r2 = await answer(token, sessionId, r1.body.interviewerMessage.id, 'No idea, sorry.').expect(200);
    const ops = llm.calls.slice(before).map((c) => c.operation);
    expect(ops).toEqual(['respond', 'turn']);
    expect(llm.calls.at(-1)!.ctx.action).toBe('next_topic');
    expect(r2.body.interviewerMessage).toMatchObject({ kind: 'question', topicId: 't2' });
    // Exactly one interviewer reply per answer, even on the fallback path.
    expect(await InterviewMessage.countDocuments({ sessionId, role: 'interviewer' })).toBe(3);
  });

  it('closes from the same call at the question limit and rejects further answers', async () => {
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview({ maxQuestions: 3 });
    let q = first;
    let res: any;
    for (let i = 0; i < 5 && q.kind !== 'closing'; i++) {
      res = (await answer(token, sessionId, q.id, `Detailed answer ${i}`).expect(200)).body;
      q = res.interviewerMessage;
    }
    expect(res.completed).toBe(true);
    expect(q.kind).toBe('closing');
    expect(llm.calls.some((c) => c.operation === 'closing')).toBe(false);
    await answer(token, sessionId, first.id, 'One more').expect(409);
  });
});

describe('latency settings', () => {
  class CapturingProvider implements LLMProvider {
    readonly name = 'capture';
    reqs: ChatRequest[] = [];
    async chat(req: ChatRequest): Promise<ChatResponse> {
      this.reqs.push(req);
      return { content: '{"ok":true}', model: req.model, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, reasoningTokens: 0 } };
    }
  }
  it('sends LLM_REASONING_EFFORT for live calls and the evaluation effort for evaluations', async () => {
    const p = new CapturingProvider();
    setLLMProvider(p);
    const schema = z.object({ ok: z.boolean() });
    const res = await generateStructured({ operation: 'respond', schema, system: 's', user: 'u' });
    expect(res.usage).toEqual({ promptTokens: 1, completionTokens: 1, reasoningTokens: 0 });
    await generateStructured({ operation: 'evaluate', schema, system: 's', user: 'u', latencyClass: 'evaluation' });
    expect(env.LLM_REASONING_EFFORT).toBe('low');
    expect(p.reqs[0]!.reasoningEffort).toBe('low');
    expect(p.reqs[1]!.reasoningEffort).toBeUndefined(); // LLM_EVALUATION_REASONING_EFFORT=default
  });

  it('OpenRouter sends the reasoning effort and reports reasoning tokens', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          model: 'google/gemini-3.8-flash',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14, completion_tokens_details: { reasoning_tokens: 6 } },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const p = new OpenRouterProvider({ apiKey: 'sk-test', baseUrl: 'https://openrouter.ai/api/v1', appUrl: 'x' });
      const r = await p.chat({ operation: 'respond', model: 'google/gemini-3.8-flash', messages: [], json: true, reasoningEffort: 'low', signal: new AbortController().signal });
      expect(r.usage).toMatchObject({ reasoningTokens: 6 });
      const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
      expect(body.reasoning).toEqual({ effort: 'low' });
      await p.chat({ operation: 'x', model: 'm', messages: [], signal: new AbortController().signal });
      expect(JSON.parse((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as string).reasoning).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('ElevenLabs TTS failures are explained and reported in voice status', () => {
  class FailingTTS implements TTSProvider {
    readonly name = 'failing';
    calls = 0;
    constructor(public fail: TTSError | null) {}
    async synthesize() {
      this.calls++;
      if (this.fail) throw this.fail;
      return { audio: Buffer.from('ID3....'), contentType: 'audio/mpeg' };
    }
  }

  it('maps a restricted voice (402 paid_plan_required) to a clear reason, marks voice unavailable, and the text interview continues', async () => {
    installScript();
    const tts = new FailingTTS(new TTSError('ElevenLabs error 402', false, 402, 'paid_plan_required'));
    setTTSProvider(tts);
    const { token, sessionId, first } = await startedInterview();
    const r = await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id }).expect(503);
    expect(r.body.error.code).toBe('TTS_UNAVAILABLE');
    expect(r.body.error.message).toMatch(/requires a paid plan/);
    expect(r.body.error.message).not.toMatch(/temporarily/);
    expect(tts.calls).toBe(1); // non-retryable: not retried

    const status = await api().get('/api/v1/voice/status').set(bearer(token)).expect(200);
    expect(status.body.tts).toMatchObject({ available: false });
    expect(status.body.tts.reason).toMatch(/402 paid_plan_required/);

    // "Retry voice" really calls the provider again; once it succeeds, status recovers.
    await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id }).expect(503);
    expect(tts.calls).toBe(2);
    tts.fail = null;
    const ok = await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id }).expect(200);
    expect(ok.headers['content-type']).toMatch(/audio\/mpeg/);
    expect(ok.headers['x-tts-cache']).toBe('miss');
    expect(Number(ok.headers['x-tts-latency-ms'])).toBeGreaterThanOrEqual(0);
    expect(ok.headers['server-timing']).toMatch(/^tts;dur=\d+/);
    expect((await api().get('/api/v1/voice/status').set(bearer(token)).expect(200)).body.tts.available).toBe(true);

    await answer(token, sessionId, first.id, 'Text answers still work while voice is unavailable.').expect(200);
  });

  it('reports a rejected API key precisely', async () => {
    installScript();
    setTTSProvider(new FailingTTS(new TTSError('ElevenLabs error 401', false, 401, 'invalid_api_key')));
    const { token, sessionId, first } = await startedInterview();
    const r = await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id }).expect(503);
    expect(r.body.error.message).toMatch(/ELEVENLABS_API_KEY/);
  });

  it('reports a timeout with the configured limit', async () => {
    installScript();
    setTTSProvider(new FailingTTS(new TTSError('TTS request timed out', true, undefined, 'TIMEOUT')));
    const { token, sessionId, first } = await startedInterview();
    const r = await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id }).expect(503);
    expect(r.body.error.message).toMatch(/did not respond within \d+ ms/);
    expect(r.body.error.retryable).toBe(true);
  });

  it('keeps transient failures retryable and does not block voice', async () => {
    installScript();
    const tts = new FailingTTS(new TTSError('ElevenLabs error 503', true, 503));
    setTTSProvider(tts);
    const { token, sessionId, first } = await startedInterview();
    const r = await api().post('/api/v1/voice/tts').set(bearer(token)).send({ sessionId, messageId: first.id }).expect(503);
    expect(r.body.error.retryable).toBe(true);
    expect(tts.calls).toBe(2);
    const status = await api().get('/api/v1/voice/status').set(bearer(token)).expect(200);
    expect(status.body.tts.available).toBe(true);
  });
});
