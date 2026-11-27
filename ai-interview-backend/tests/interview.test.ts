import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/modules/ai/providers/types.js';
import { InterviewAnalysis } from '../src/models/InterviewAnalysis.js';
import { InterviewMessage } from '../src/models/InterviewMessage.js';
import { InterviewSession } from '../src/models/InterviewSession.js';
import { UsageLog } from '../src/models/UsageLog.js';
import {
  analysisJson,
  answer,
  api,
  bearer,
  createSession,
  guest,
  installScript,
  startSession,
  startedInterview,
} from './helpers.js';

const getState = async (token: string, id: string) =>
  (await api().get(`/api/v1/interviews/sessions/${id}`).set(bearer(token)).expect(200)).body;

describe('initial greeting', () => {
  it('generates a plan, a greeting and the first question, persisted atomically', async () => {
    const llm = installScript();
    const { token, sessionId, session, first } = await startedInterview();

    expect(llm.calls.map((c) => c.operation)).toEqual(['plan', 'opening']);
    expect(session.status).toBe('in_progress');
    expect(session.questionCount).toBe(1);
    expect(session.pendingQuestionMessageId).toBe(first.id);
    expect(session.coverage.length).toBeGreaterThanOrEqual(2);
    expect(session.coverage[0].status).toBe('in_progress');
    expect(first).toMatchObject({ role: 'interviewer', kind: 'question', questionNumber: 1, seq: 1, topicId: 't1' });
    expect(first.content).toMatch(/^Hello and welcome/);

    // The opening prompt carried the configuration and the first planned topic.
    const openingCtx = llm.calls[1]!.ctx;
    expect(openingCtx.interview.subject).toBe('Distributed systems');
    expect(openingCtx.firstTopic.id).toBe('t1');

    const state = await getState(token, sessionId);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toBe(first.content);
  });

  it('is idempotent: starting twice returns the same first question without new AI calls', async () => {
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview();
    const again = await startSession(token, sessionId).expect(200);
    expect(again.body.messages).toHaveLength(1);
    expect(again.body.messages[0].id).toBe(first.id);
    expect(llm.calls).toHaveLength(2);
  });

  it('a provider failure during start leaves the session startable and creates no message', async () => {
    installScript({
      opening: () => {
        throw new ProviderError('down', 'server', 503);
      },
    });
    const token = await guest();
    const session = await createSession(token);
    const res = await startSession(token, session.id).expect(502);
    expect(res.body.error).toMatchObject({ code: 'AI_PROVIDER_ERROR', retryable: true });
    const db = await InterviewSession.findById(session.id);
    expect(db).toMatchObject({ status: 'created', questionCount: 0, lock: null });
    expect(await InterviewMessage.countDocuments({ sessionId: session.id })).toBe(0);

    installScript();
    const ok = await startSession(token, session.id).expect(200);
    expect(ok.body.session.questionCount).toBe(1);
  });

  it('requires an Idempotency-Key', async () => {
    installScript();
    const token = await guest();
    const session = await createSession(token);
    const res = await api().post(`/api/v1/interviews/sessions/${session.id}/start`).set(bearer(token)).expect(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});

describe('adaptive follow-up and answer understanding', () => {
  it('asks a follow-up grounded in the actual answer when the analysis finds gaps', async () => {
    const llm = installScript({
      analyze: () => analysisJson({ action: 'follow_up', followUpFocus: 'why they chose Raft over Paxos', quality: 'weak' }),
    });
    const { token, sessionId, first } = await startedInterview();
    const candidateAnswer = 'I would use Raft because it is simpler, but I am not sure about the details.';
    const res = await answer(token, sessionId, first.id, candidateAnswer).expect(200);

    expect(res.body.interviewerMessage).toMatchObject({ kind: 'follow_up', questionNumber: 2, topicId: 't1' });
    expect(res.body.session.questionCount).toBe(2);

    // ONE call analysed the real question and answer and produced the reply.
    const answerCalls = llm.calls.filter((c) => !['plan', 'opening'].includes(c.operation));
    expect(answerCalls.map((c) => c.operation)).toEqual(['respond']);
    const respondCtx = answerCalls[0]!.ctx;
    expect(respondCtx.latestAnswer.text).toBe(candidateAnswer);
    expect(respondCtx.latestQuestion.text).toBe(first.content.replace(/^Hello and welcome, I am your interviewer today\. /, ''));
    expect(respondCtx.allowedActions).toEqual(expect.arrayContaining(['follow_up', 'next_topic', 'clarify', 'close']));
    expect(respondCtx.currentTopic.id).toBe('t1');
    const out = JSON.parse(answerCalls[0]!.output!);
    expect(out.reply.action).toBe('follow_up');
    expect(out.analysis.recommendation.followUpFocus).toBe('why they chose Raft over Paxos');
    expect(res.body.interviewerMessage.content).toBe(out.reply.message);

    // Internal analysis persisted but never returned to the client.
    const analysis = await InterviewAnalysis.findOne({ sessionId });
    expect(analysis).toMatchObject({ quality: 'weak', decision: { action: 'follow_up' } });
    expect(JSON.stringify(res.body)).not.toContain('missingPoints');
  });

  it('caps follow-ups per topic, then moves to the next topic', async () => {
    const llm = installScript({ analyze: () => analysisJson({ action: 'follow_up' }) });
    const { token, sessionId, first } = await startedInterview({ maxQuestions: 10 });
    let q = first;
    const kinds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await answer(token, sessionId, q.id, `Answer number ${i}`).expect(200);
      q = res.body.interviewerMessage;
      kinds.push(`${q.kind}:${q.topicId}`);
    }
    expect(kinds).toEqual(['follow_up:t1', 'follow_up:t1', 'question:t2']);
    const state = await getState(token, sessionId);
    expect(state.session.coverage.find((t: any) => t.id === 't1').status).toBe('covered');
    // Follow-ups were capped before the call: the model was only offered allowed actions.
    const lastRespond = llm.calls.filter((c) => c.operation === 'respond').at(-1)!;
    expect(lastRespond.ctx.allowedActions).not.toContain('follow_up');
    expect(JSON.parse(lastRespond.output!).reply.action).toBe('next_topic');
    expect(llm.calls.some((c) => c.operation === 'turn')).toBe(false);
  });

  it('clarification requests rephrase the same question without consuming the question budget', async () => {
    installScript({
      analyze: (_ctx, call) =>
        call === 0 ? analysisJson({ candidateIntent: 'clarification_request', quality: 'no_answer' }) : analysisJson(),
    });
    const { token, sessionId, first } = await startedInterview();
    const res = await answer(token, sessionId, first.id, 'Sorry, could you rephrase that?').expect(200);
    expect(res.body.interviewerMessage.questionNumber).toBe(1);
    expect(res.body.session.questionCount).toBe(1);
    const res2 = await answer(token, sessionId, res.body.interviewerMessage.id, 'Leader election uses randomized timeouts.').expect(200);
    expect(res2.body.interviewerMessage.questionNumber).toBe(2);
  });

  it('a stop request ends the interview early with a closing message', async () => {
    installScript({ analyze: () => analysisJson({ candidateIntent: 'stop_request', action: 'close' }) });
    const { token, sessionId, first } = await startedInterview();
    const res = await answer(token, sessionId, first.id, 'I would like to stop the interview now.').expect(200);
    expect(res.body.completed).toBe(true);
    expect(res.body.interviewerMessage.kind).toBe('closing');
    expect(res.body.session).toMatchObject({ status: 'ended_early', endReason: 'candidate_requested_end', pendingQuestionMessageId: null });
  });
});

describe('repetition prevention', () => {
  it('rejects a repeated question from the model and regenerates', async () => {
    const llm = installScript({
      turn: (ctx, call) =>
        call === 0
          ? { message: `Thanks. ${ctx.previousQuestions[0]}`, question: ctx.previousQuestions[0] }
          : undefined,
    });
    const { token, sessionId, first } = await startedInterview();
    const res = await answer(token, sessionId, first.id, 'Randomized election timeouts.').expect(200);
    const turnCalls = llm.calls.filter((c) => c.operation === 'respond');
    expect(turnCalls).toHaveLength(2);
    expect(turnCalls[1]!.messages.at(-1)!.content).toMatch(/repeats a previously asked question/);
    expect(res.body.interviewerMessage.content).not.toContain('leader election');
  });

  it('passes all previous questions to the generator', async () => {
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview();
    let q = first;
    for (let i = 0; i < 3; i++) q = (await answer(token, sessionId, q.id, `Answer ${i} with detail`).expect(200)).body.interviewerMessage;
    const lastTurn = llm.calls.filter((c) => c.operation === 'respond').at(-1)!.ctx;
    expect(lastTurn.previousQuestions).toHaveLength(3);
    const contents = (await getState(token, sessionId)).messages.filter((m: any) => m.role === 'interviewer').map((m: any) => m.content);
    expect(new Set(contents).size).toBe(contents.length);
  });

  it('fails the turn without side effects when the model keeps repeating', async () => {
    installScript({ turn: (ctx) => ({ message: `Again: ${ctx.previousQuestions[0]}`, question: ctx.previousQuestions[0] }) });
    const { token, sessionId, first } = await startedInterview();
    const res = await answer(token, sessionId, first.id, 'Some answer').expect(502);
    expect(res.body.error).toMatchObject({ code: 'AI_OUTPUT_INVALID', retryable: true });
    const s = await InterviewSession.findById(sessionId);
    expect(s!.questionCount).toBe(1);
    expect(s!.pendingQuestionMessageId!.toString()).toBe(first.id);
  });
});

describe('question-limit and duration enforcement', () => {
  it('never exceeds maxQuestions; follow-ups count toward the limit', async () => {
    installScript({ analyze: (_c, call) => analysisJson({ action: call % 2 === 0 ? 'follow_up' : 'move_on' }) });
    const { token, sessionId, first } = await startedInterview({ maxQuestions: 4 });
    let q = first;
    const kinds: string[] = [];
    let completed = false;
    for (let i = 0; i < 10 && !completed; i++) {
      const res = await answer(token, sessionId, q.id, `Detailed answer ${i}`).expect(200);
      q = res.body.interviewerMessage;
      kinds.push(q.kind);
      completed = res.body.completed;
      expect(res.body.session.questionCount).toBeLessThanOrEqual(4);
    }
    expect(completed).toBe(true);
    expect(kinds).toEqual(['follow_up', 'question', 'follow_up', 'closing']);
    const s = await InterviewSession.findById(sessionId);
    expect(s).toMatchObject({ status: 'completed', questionCount: 4, endReason: 'question_limit' });
    const asked = await InterviewMessage.countDocuments({ sessionId, role: 'interviewer', kind: { $in: ['question', 'follow_up'] } });
    expect(asked).toBe(4);
  });

  it('answers after completion are rejected', async () => {
    installScript({ analyze: () => analysisJson({ candidateIntent: 'stop_request', action: 'close' }) });
    const { token, sessionId, first } = await startedInterview();
    await answer(token, sessionId, first.id, 'stop the interview').expect(200);
    const res = await answer(token, sessionId, first.id, 'late answer').expect(409);
    expect(res.body.error.code).toBe('SESSION_NOT_ACTIVE');
  });

  it('closes the interview when the duration has elapsed', async () => {
    installScript({ analyze: () => analysisJson({ action: 'follow_up' }) });
    const { token, sessionId, first } = await startedInterview();
    await InterviewSession.updateOne({ _id: sessionId }, { $set: { endsAt: new Date(Date.now() - 1000) } });
    const res = await answer(token, sessionId, first.id, 'Final thoughts').expect(200);
    expect(res.body.interviewerMessage.kind).toBe('closing');
    expect(res.body.session).toMatchObject({ status: 'completed', endReason: 'time_limit' });
  });

  it('closes abandoned sessions after the grace period on read', async () => {
    installScript();
    const { token, sessionId } = await startedInterview();
    await InterviewSession.updateOne({ _id: sessionId }, { $set: { endsAt: new Date(Date.now() - 60 * 60 * 1000) } });
    const state = await getState(token, sessionId);
    expect(state.session).toMatchObject({ status: 'ended_early', endReason: 'timed_out', evaluationStatus: 'skipped' });
  });
});

describe('provider failure handling', () => {
  it('never loses the answer or increments the counter when the provider fails; retry with the same key resumes', async () => {
    let failing = true;
    const llm = installScript({
      analyze: () => {
        if (failing) throw new ProviderError('upstream 500', 'server', 500);
        return analysisJson();
      },
    });
    const { token, sessionId, first } = await startedInterview();
    const key = randomUUID();
    const res = await answer(token, sessionId, first.id, 'My answer about Raft', key).expect(502);
    expect(res.body.error).toMatchObject({ code: 'AI_PROVIDER_ERROR', retryable: true });
    expect(llm.calls.filter((c) => c.operation === 'respond')).toHaveLength(3); // retried

    let s = await InterviewSession.findById(sessionId);
    expect(s).toMatchObject({ questionCount: 1, lock: null });
    expect(s!.pendingQuestionMessageId!.toString()).toBe(first.id);
    const saved = await InterviewMessage.find({ sessionId, role: 'candidate' });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ content: 'My answer about Raft', replyState: 'awaiting_reply' });
    expect((await getState(token, sessionId)).session.processing).toBe(false);

    // A new key for the same question is refused while the earlier answer is pending.
    const other = await answer(token, sessionId, first.id, 'A different answer').expect(409);
    expect(other.body.error.code).toBe('ANSWER_PENDING');

    failing = false;
    const ok = await answer(token, sessionId, first.id, 'My answer about Raft', key).expect(200);
    expect(ok.body.answer.id).toBe(saved[0]!._id.toString());
    expect(ok.body.session.questionCount).toBe(2);
    expect(await InterviewMessage.countDocuments({ sessionId, role: 'candidate' })).toBe(1);
    s = await InterviewSession.findById(sessionId);
    expect(s!.questionCount).toBe(2);
  });

  it('POST /retry resumes a pending answer without the original key', async () => {
    let failing = true;
    installScript({
      turn: () => {
        if (failing) throw new ProviderError('timeout', 'timeout');
        return undefined;
      },
    });
    const { token, sessionId, first } = await startedInterview();
    await answer(token, sessionId, first.id, 'An answer').expect(502);
    failing = false;
    const res = await api().post(`/api/v1/interviews/sessions/${sessionId}/retry`).set(bearer(token)).expect(200);
    expect(res.body.answer.content).toBe('An answer');
    expect(res.body.session.questionCount).toBe(2);
  });

  it('records failed provider calls in usage logs', async () => {
    installScript({
      analyze: () => {
        throw new ProviderError('bad request', 'bad_request', 400);
      },
    });
    const { token, sessionId, first } = await startedInterview();
    await answer(token, sessionId, first.id, 'x y z').expect(502);
    const failed = await UsageLog.findOne({ sessionId, operation: 'respond' });
    expect(failed).toMatchObject({ success: false, errorCode: 'PROVIDER_BAD_REQUEST' });
  });
});

describe('concurrency and idempotency', () => {
  it('identical concurrent submissions (same key) produce exactly one answer and one reply', async () => {
    installScript({
      analyze: async () => {
        await new Promise((r) => setTimeout(r, 150));
        return analysisJson();
      },
    });
    const { token, sessionId, first } = await startedInterview();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => answer(token, sessionId, first.id, 'Same answer', key)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
    for (const r of results) {
      if (r.status !== 200) expect(r.body.error.code).toBe('SESSION_BUSY');
    }
    expect(await InterviewMessage.countDocuments({ sessionId, role: 'candidate' })).toBe(1);
    expect(await InterviewMessage.countDocuments({ sessionId, role: 'interviewer' })).toBe(2);

    // After processing, the same key replays the identical result.
    const replay = await answer(token, sessionId, first.id, 'Same answer', key).expect(200);
    const okBody = results.find((r) => r.status === 200)!.body;
    expect(replay.body.interviewerMessage.id).toBe(okBody.interviewerMessage.id);
    expect(replay.body.interviewerMessage.content).toBe(okBody.interviewerMessage.content);
  });

  it('concurrent submissions with different keys: one wins, others are rejected', async () => {
    installScript({
      analyze: async () => {
        await new Promise((r) => setTimeout(r, 150));
        return analysisJson();
      },
    });
    const { token, sessionId, first } = await startedInterview();
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => answer(token, sessionId, first.id, `Answer ${i}`)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((r) => r.status !== 200)) {
      expect(r.status).toBe(409);
      expect(['SESSION_BUSY', 'QUESTION_MISMATCH', 'ANSWER_PENDING']).toContain(r.body.error.code);
    }
    expect(await InterviewMessage.countDocuments({ sessionId, role: 'candidate' })).toBe(1);
    const s = await InterviewSession.findById(sessionId);
    expect(s!.questionCount).toBe(2);
  });

  it('rejects reuse of an idempotency key with different content', async () => {
    installScript();
    const { token, sessionId, first } = await startedInterview();
    const key = randomUUID();
    await answer(token, sessionId, first.id, 'Original', key).expect(200);
    const res = await answer(token, sessionId, first.id, 'Changed', key).expect(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects answers to a question that is no longer pending', async () => {
    installScript();
    const { token, sessionId, first } = await startedInterview();
    await answer(token, sessionId, first.id, 'First answer').expect(200);
    const res = await answer(token, sessionId, first.id, 'Answer to old question').expect(409);
    expect(res.body.error.code).toBe('QUESTION_MISMATCH');
  });
});

describe('persistence and frontend/backend consistency', () => {
  it('persists every message in order with analyses and replies, matching what the API returned and what the LLM produced', async () => {
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview({ maxQuestions: 3 });
    const returned: any[] = [first];
    let q = first;
    let completed = false;
    let answered = 0;
    for (let i = 0; !completed && i < 6; i++) {
      const res = await answer(token, sessionId, q.id, `  Answer   ${i}\twith spacing  `, randomUUID(), i === 1 ? 'voice' : 'text').expect(200);
      returned.push(res.body.answer, res.body.interviewerMessage);
      q = res.body.interviewerMessage;
      completed = res.body.completed;
      answered++;
    }
    expect(completed).toBe(true);
    expect(q.kind).toBe('closing');

    const state = await getState(token, sessionId);
    expect(state.messages.map((m: any) => m.seq)).toEqual(Array.from({ length: 1 + 2 * answered }, (_, i) => i + 1));
    // Exactly what the REST responses returned (ids and content), in seq order.
    expect(state.messages.map((m: any) => [m.id, m.content])).toEqual(returned.map((m) => [m.id, m.content]));
    // Interviewer content is exactly the model's "message" field: nothing rewritten anywhere.
    const interviewer = state.messages.filter((m: any) => m.role === 'interviewer');
    const generated = llm.calls
      .filter((c) => ['opening', 'respond', 'turn', 'closing'].includes(c.operation))
      .map((c) => {
        const out = JSON.parse(c.output!);
        return c.operation === 'respond' ? out.reply.message : out.message;
      });
    expect(interviewer.map((m: any) => m.content)).toEqual(generated);
    // Answers are stored with normalised whitespace but identical wording.
    expect(state.messages[1].content).toBe('Answer 0 with spacing');
    expect(state.messages[3].inputMode).toBe('voice');

    expect(await InterviewAnalysis.countDocuments({ sessionId })).toBe(answered);
    const answers = await InterviewMessage.find({ sessionId, role: 'candidate' });
    expect(answers.every((a) => a.replyState === 'replied' && a.replyMessageId)).toBe(true);
  });
});
