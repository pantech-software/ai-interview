import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ScriptedProvider } from './scripted.js';
import { setLLMProvider } from '../src/modules/ai/providers/index.js';
import { ProviderError, type ChatRequest } from '../src/modules/ai/providers/types.js';

export const app = createApp();
export const api = () => request(app);

export async function guest(): Promise<string> {
  const res = await api().post('/api/v1/auth/guest').expect(201);
  return res.body.accessToken as string;
}

export async function registerUser(email = `u${randomUUID().slice(0, 8)}@example.com`, password = 'password123') {
  const res = await api().post('/api/v1/auth/register').send({ name: 'Test User', email, password }).expect(201);
  return { token: res.body.accessToken as string, user: res.body.user, email, password, cookies: res.headers['set-cookie'] };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export const baseConfig = {
  interviewType: 'technical',
  subject: 'Distributed systems',
  targetOrganization: 'Example Corp',
  role: 'Backend engineer',
  difficulty: 'intermediate',
  language: 'en',
  mode: 'text',
  durationMinutes: 15,
  maxQuestions: 6,
  background: 'Backend engineer with 3 years of experience',
};

export async function createSession(token: string, overrides: Partial<typeof baseConfig> = {}) {
  const res = await api()
    .post('/api/v1/interviews/sessions')
    .set(bearer(token))
    .send({ config: { ...baseConfig, ...overrides } })
    .expect(201);
  return res.body.session as { id: string; [k: string]: any };
}

export function startSession(token: string, sessionId: string, key = randomUUID()) {
  return api().post(`/api/v1/interviews/sessions/${sessionId}/start`).set(bearer(token)).set('Idempotency-Key', key);
}

export function answer(
  token: string,
  sessionId: string,
  questionMessageId: string,
  content: string,
  key: string = randomUUID(),
  inputMode: 'text' | 'voice' = 'text',
) {
  return api()
    .post(`/api/v1/interviews/sessions/${sessionId}/answer`)
    .set(bearer(token))
    .set('Idempotency-Key', key)
    .send({ questionMessageId, content, inputMode });
}

// ---------------------------------------------------------------------------------------------
// Scripted interview LLM
// ---------------------------------------------------------------------------------------------
export type Analysis = {
  candidateIntent?: string;
  quality?: string;
  action?: 'follow_up' | 'move_on' | 'close';
  followUpFocus?: string | null;
  nextTopicId?: string | null;
  difficultyAdjustment?: string;
};

export function analysisJson(a: Analysis = {}) {
  const action = a.action ?? 'move_on';
  return {
    understanding: 'The candidate explained their approach.',
    candidateIntent: a.candidateIntent ?? 'answer',
    quality: a.quality ?? 'adequate',
    scores: { relevance: 70, completeness: 60, clarity: 75, depth: 50, accuracy: 70 },
    keyPointsCovered: ['point A'],
    missingInformation: ['point B'],
    misconceptions: [],
    contradictions: [],
    recommendation: {
      action,
      followUpFocus: action === 'follow_up' ? (a.followUpFocus ?? 'the trade-off they mentioned') : null,
      nextTopicId: a.nextTopicId ?? null,
      difficultyAdjustment: a.difficultyAdjustment ?? 'maintain',
      rationale: 'test rationale',
    },
  };
}

const DISTINCT_QUESTIONS = [
  'How does leader election work in a Raft cluster?',
  'Why would you choose eventual consistency for a shopping cart service?',
  'What happens to quorum writes when a network partition isolates two replicas?',
  'Which metrics would you monitor to detect replication lag early?',
  'How do idempotency keys prevent duplicate payments under retries?',
  'When is two-phase commit an acceptable choice despite its blocking behaviour?',
  'How would you shard a user table to avoid hot partitions?',
  'What role do vector clocks play in conflict detection?',
  'How do you test a system for correctness under clock skew?',
  'Why do CRDTs converge without coordination?',
  'What limits the throughput of a single Kafka partition?',
  'How would you design backpressure between two microservices?',
];

export interface InterviewScript {
  plan?: (ctx: any) => unknown;
  opening?: (ctx: any) => unknown;
  analyze?: (ctx: any, call: number) => unknown;
  turn?: (ctx: any, call: number) => unknown;
  closing?: (ctx: any) => unknown;
  evaluate?: (ctx: any, call: number) => unknown;
}

export function defaultEvaluation(ctx: any) {
  const dims = (score: number) => ({ score, comment: 'Specific evidence-based comment.', evidence: ['Q1: quoted answer'] });
  return {
    dimensions: {
      communication: dims(80),
      relevance: dims(70),
      completeness: dims(60),
      subjectUnderstanding: dims(50),
      criticalThinking: dims(90),
    },
    summary: 'Solid performance overall.',
    strengths: ['Clear structure'],
    weaknesses: ['Limited depth on consistency models'],
    missingInformation: ['Did not mention quorum sizing'],
    questionFeedback: (ctx.transcript ?? []).map((q: any) => ({
      questionNumber: q.questionNumber,
      answerSummary: `Summary of: ${q.answer}`,
      score: 70,
      feedback: 'Good, add examples.',
      idealAnswerPoints: ['Point 1', 'Point 2'],
    })),
    recommendations: [{ title: 'Practice trade-offs', detail: 'Explain alternatives explicitly.', priority: 'high' }],
    practiceTopics: ['Consistency models', 'Consensus algorithms'],
  };
}

/** Installs a scripted provider that behaves like a well-formed interview LLM by default. */
export function installScript(script: InterviewScript = {}) {
  const counters: Record<string, number> = {};
  let questionIdx = 0;
  const provider = new ScriptedProvider(async (req: ChatRequest, ctx: any) => {
    const op = req.operation;
    const call = (counters[op] = (counters[op] ?? 0) + 1) - 1;
    switch (op) {
      case 'plan':
        return script.plan?.(ctx) ?? {
          topics: Array.from({ length: ctx.topicCount ?? 4 }, (_, i) => ({
            title: `Topic ${i + 1}`,
            description: `Description ${i + 1}`,
            priority: i < 2 ? 1 : 3,
            targetQuestions: 2,
          })),
        };
      case 'opening':
        return script.opening?.(ctx) ?? {
          message: `Hello and welcome, I am your interviewer today. ${DISTINCT_QUESTIONS[0]}`,
          question: DISTINCT_QUESTIONS[0],
        };
      case 'respond': {
        // The single per-answer call: compose the scripted analysis and reply like a
        // well-behaved model would (respecting allowedActions).
        const aCall = (counters.analyze = (counters.analyze ?? 0) + 1) - 1;
        const analysis: any = (await script.analyze?.(ctx, aCall)) ?? analysisJson();
        if (typeof analysis !== 'object' || analysis === null || !analysis.recommendation) return analysis;
        const allowed: string[] = ctx.allowedActions ?? [];
        const intent = analysis.candidateIntent;
        const rec = analysis.recommendation.action;
        const action =
          intent === 'stop_request'
            ? 'close'
            : (intent === 'clarification_request' || (analysis.quality === 'no_answer' && (intent === 'answer' || intent === 'other'))) && allowed.includes('clarify')
              ? 'clarify'
              : rec === 'follow_up' && allowed.includes('follow_up')
                ? 'follow_up'
                : allowed.includes('next_topic')
                  ? 'next_topic'
                  : 'close';
        const options: { id: string }[] = ctx.nextTopicOptions ?? [];
        const topicId =
          action === 'next_topic'
            ? (options.find((t) => t.id === analysis.recommendation.nextTopicId)?.id ?? options[0]?.id ?? null)
            : action === 'close'
              ? null
              : (ctx.currentTopic?.id ?? null);
        if (action === 'close') {
          const closing: any = script.closing?.(ctx) ?? { message: 'Thank you for your time. Your feedback report will be prepared shortly.' };
          return { analysis, reply: { action, topicId, message: closing.message, question: null } };
        }
        const tCall = (counters.turn = (counters.turn ?? 0) + 1) - 1;
        const custom: any = await script.turn?.({ ...ctx, action }, tCall);
        if (custom !== undefined && (typeof custom !== 'object' || custom === null)) return custom;
        let turn = custom;
        if (!turn) {
          if (action === 'clarify') turn = { message: `Let me rephrase. ${ctx.lastQuestion}`, question: ctx.lastQuestion };
          else {
            questionIdx++;
            const q = DISTINCT_QUESTIONS[questionIdx % DISTINCT_QUESTIONS.length]!;
            turn = { message: `Thanks for that. ${q}`, question: q };
          }
        }
        return { analysis, reply: { action, topicId, message: turn.message, question: turn.question } };
      }
      case 'analyze':
        return script.analyze?.(ctx, call) ?? analysisJson();
      case 'turn': {
        const custom = script.turn?.(ctx, call);
        if (custom !== undefined) return custom;
        if (ctx.action === 'clarify') return { message: `Let me rephrase. ${ctx.lastQuestion}`, question: ctx.lastQuestion };
        questionIdx++;
        const q = DISTINCT_QUESTIONS[questionIdx % DISTINCT_QUESTIONS.length]!;
        return { message: `Thanks for that. ${q}`, question: q };
      }
      case 'closing':
        return script.closing?.(ctx) ?? { message: 'Thank you for your time. Your feedback report will be prepared shortly.' };
      case 'evaluate':
        return script.evaluate?.(ctx, call) ?? defaultEvaluation(ctx);
      default:
        throw new ProviderError(`unexpected op ${op}`, 'bad_request');
    }
  });
  setLLMProvider(provider);
  return provider;
}

/** Starts an interview and returns the session + first question. */
export async function startedInterview(overrides: Partial<typeof baseConfig> = {}, token?: string) {
  const t = token ?? (await guest());
  const session = await createSession(t, overrides);
  const res = await startSession(t, session.id);
  if (res.status !== 200) throw new Error(`start failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: t, sessionId: session.id, session: res.body.session, first: res.body.messages[0] };
}
