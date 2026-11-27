import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/modules/ai/providers/types.js';
import { computeOverallScore, waitForEvaluations } from '../src/modules/evaluation/evaluation.service.js';
import { setSetting } from '../src/modules/settings/settings.service.js';
import { InterviewMessage } from '../src/models/InterviewMessage.js';
import { InterviewReport } from '../src/models/InterviewReport.js';
import { InterviewSession } from '../src/models/InterviewSession.js';
import { analysisJson, answer, api, bearer, defaultEvaluation, installScript, startedInterview } from './helpers.js';

async function completeInterview(maxQuestions = 3) {
  const llm = installScript();
  const ctx = await startedInterview({ maxQuestions });
  let q = ctx.first;
  let completed = false;
  while (!completed) {
    const res = await answer(ctx.token, ctx.sessionId, q.id, `A thoughtful answer to question ${q.questionNumber}`).expect(200);
    q = res.body.interviewerMessage;
    completed = res.body.completed;
  }
  await waitForEvaluations();
  return { ...ctx, llm };
}

describe('final evaluation', () => {
  it('evaluates a completed interview automatically with question-wise feedback', async () => {
    const { token, sessionId, llm } = await completeInterview(3);
    const res = await api().get(`/api/v1/interviews/sessions/${sessionId}/report`).set(bearer(token)).expect(200);
    const report = res.body.report;

    // Overall score computed server-side from weighted dimensions (80,70,60,50,90).
    expect(report.overallScore).toBe(Math.round(80 * 0.2 + 70 * 0.2 + 60 * 0.2 + 50 * 0.25 + 90 * 0.15));
    expect(report.isPartial).toBe(false);
    expect(Object.keys(report.dimensions).sort()).toEqual(
      ['communication', 'completeness', 'criticalThinking', 'relevance', 'subjectUnderstanding'],
    );
    expect(report.strengths.length).toBeGreaterThan(0);
    expect(report.weaknesses.length).toBeGreaterThan(0);
    expect(report.missingInformation.length).toBeGreaterThan(0);
    expect(report.recommendations[0]).toMatchObject({ priority: 'high' });

    // One feedback entry per answered question, linked to real question messages.
    const questions = await InterviewMessage.find({ sessionId, role: 'interviewer', kind: { $in: ['question', 'follow_up'] } });
    expect(report.questionFeedback).toHaveLength(questions.length);
    for (const fb of report.questionFeedback) {
      const q = questions.find((m) => m._id.toString() === fb.questionMessageId);
      expect(q).toBeDefined();
      expect(fb.question).toBe(q!.question);
    }

    // The evaluator saw every Q/A with the internal analyses.
    const evalCtx = llm.calls.find((c) => c.operation === 'evaluate')!.ctx;
    expect(evalCtx.transcript).toHaveLength(questions.length);
    expect(evalCtx.transcript[0].analysis.scores.relevance).toBe(70);

    const session = await InterviewSession.findById(sessionId);
    expect(session).toMatchObject({ evaluationStatus: 'completed', overallScore: report.overallScore });
  });

  it('repairs evaluations that omit a question', async () => {
    const { token, sessionId } = await (async () => {
      installScript({
        evaluate: (ctx, call) => {
          const full = defaultEvaluation(ctx);
          return call === 0 ? { ...full, questionFeedback: full.questionFeedback.slice(1) } : full;
        },
      });
      const ctx = await startedInterview({ maxQuestions: 3 });
      let q = ctx.first;
      let completed = false;
      while (!completed) {
        const r = await answer(ctx.token, ctx.sessionId, q.id, 'An answer with substance').expect(200);
        q = r.body.interviewerMessage;
        completed = r.body.completed;
      }
      await waitForEvaluations();
      return ctx;
    })();
    const res = await api().get(`/api/v1/interviews/sessions/${sessionId}/report`).set(bearer(token)).expect(200);
    const questions = await InterviewMessage.countDocuments({ sessionId, role: 'interviewer', kind: { $in: ['question', 'follow_up'] } });
    expect(res.body.report.questionFeedback).toHaveLength(questions);
  });

  it('marks evaluation failed when the provider is down, and allows a retry', async () => {
    let down = true;
    installScript({
      evaluate: (ctx) => {
        if (down) throw new ProviderError('down', 'server', 503);
        return defaultEvaluation(ctx);
      },
    });
    const ctx = await startedInterview({ maxQuestions: 3 });
    let q = ctx.first;
    let completed = false;
    while (!completed) {
      const r = await answer(ctx.token, ctx.sessionId, q.id, 'Answer').expect(200);
      q = r.body.interviewerMessage;
      completed = r.body.completed;
    }
    await waitForEvaluations();
    expect((await InterviewSession.findById(ctx.sessionId))!.evaluationStatus).toBe('failed');
    await api().get(`/api/v1/interviews/sessions/${ctx.sessionId}/report`).set(bearer(ctx.token)).expect(409).expect((r) => expect(r.body.error).toMatchObject({ code: "EVALUATION_FAILED", retryable: true }));

    down = false;
    await api().post(`/api/v1/interviews/sessions/${ctx.sessionId}/evaluate`).set(bearer(ctx.token)).expect(202);
    await waitForEvaluations();
    await api().get(`/api/v1/interviews/sessions/${ctx.sessionId}/report`).set(bearer(ctx.token)).expect(200);
  });

  it('does not evaluate incomplete interviews by default', async () => {
    const llm = installScript();
    const { token, sessionId, first } = await startedInterview();
    await answer(token, sessionId, first.id, 'One answer').expect(200);
    const end = await api().post(`/api/v1/interviews/sessions/${sessionId}/complete`).set(bearer(token)).send({}).expect(200);
    expect(end.body.session).toMatchObject({ status: 'ended_early', evaluationStatus: 'skipped' });
    await waitForEvaluations();
    expect(llm.calls.some((c) => c.operation === 'evaluate')).toBe(false);
    const res = await api().post(`/api/v1/interviews/sessions/${sessionId}/evaluate`).set(bearer(token)).expect(409);
    expect(res.body.error.code).toBe('EVALUATION_NOT_ALLOWED');
    expect(await InterviewReport.countDocuments({ sessionId })).toBe(0);
  });

  it('evaluates incomplete interviews only when explicitly configured, marked partial', async () => {
    await setSetting('evaluation.allowIncomplete', true);
    await setSetting('evaluation.minAnsweredForPartial', 2);
    installScript({ analyze: () => analysisJson({ action: 'follow_up' }) });
    const { token, sessionId, first } = await startedInterview();
    const r1 = await answer(token, sessionId, first.id, 'First answer').expect(200);

    // Only one answer: below the minimum → skipped even though allowed.
    const tooFew = await startedInterview();
    await answer(tooFew.token, tooFew.sessionId, tooFew.first.id, 'only one').expect(200);
    const skipped = await api().post(`/api/v1/interviews/sessions/${tooFew.sessionId}/complete`).set(bearer(tooFew.token)).send({}).expect(200);
    expect(skipped.body.session.evaluationStatus).toBe('skipped');

    await answer(token, sessionId, r1.body.interviewerMessage.id, 'Second answer').expect(200);
    const end = await api().post(`/api/v1/interviews/sessions/${sessionId}/complete`).set(bearer(token)).send({ reason: 'out of time' }).expect(200);
    expect(end.body.session.evaluationStatus).toBe('pending');
    await waitForEvaluations();
    const res = await api().get(`/api/v1/interviews/sessions/${sessionId}/report`).set(bearer(token)).expect(200);
    expect(res.body.report.isPartial).toBe(true);
    expect(res.body.report.questionFeedback).toHaveLength(2);
  });

  it('cannot evaluate an interview that is still in progress', async () => {
    installScript();
    const { token, sessionId } = await startedInterview();
    const res = await api().post(`/api/v1/interviews/sessions/${sessionId}/evaluate`).set(bearer(token)).expect(409);
    expect(res.body.error.code).toBe('EVALUATION_NOT_ALLOWED');
  });

  it('computeOverallScore clamps and weights', () => {
    const d = (s: number) => ({ score: s, comment: 'c', evidence: [] as string[] });
    expect(computeOverallScore({ communication: d(100), relevance: d(100), completeness: d(100), subjectUnderstanding: d(100), criticalThinking: d(100) })).toBe(100);
    expect(computeOverallScore({ communication: d(0), relevance: d(0), completeness: d(0), subjectUnderstanding: d(0), criticalThinking: d(0) })).toBe(0);
  });
});
