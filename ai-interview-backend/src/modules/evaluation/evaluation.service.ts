/**
 * Final evaluation and report generation.
 *
 * Runs as an in-process background job after an interview completes (or on explicit request).
 * Evaluation is generated only for completed interviews, or for interviews that ended early
 * when `evaluation.allowIncomplete` is enabled in system_settings.
 */
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { InterviewAnalysis } from '../../models/InterviewAnalysis.js';
import { InterviewMessage } from '../../models/InterviewMessage.js';
import { InterviewReport, serializeReport } from '../../models/InterviewReport.js';
import { InterviewSession, serializeSession, type InterviewSessionDoc } from '../../models/InterviewSession.js';
import { publish } from '../../realtime/events.js';
import { generateStructured } from '../ai/llmClient.js';
import { buildQAPairs, interviewCtx } from '../engine/context.js';
import { evaluatePrompt, type EvaluateCtx } from '../engine/prompts.js';
import { EvaluationSchema, type EvaluationOutput } from '../engine/schemas.js';
import { getSetting } from '../settings/settings.service.js';

export const DIMENSION_WEIGHTS = {
  communication: 0.2,
  relevance: 0.2,
  completeness: 0.2,
  subjectUnderstanding: 0.25,
  criticalThinking: 0.15,
} as const;

/** Overall score is computed server-side from the dimension scores, not taken from the model. */
export function computeOverallScore(dims: EvaluationOutput['dimensions']): number {
  const total = (Object.keys(DIMENSION_WEIGHTS) as (keyof typeof DIMENSION_WEIGHTS)[]).reduce(
    (acc, k) => acc + dims[k].score * DIMENSION_WEIGHTS[k],
    0,
  );
  return Math.round(Math.min(100, Math.max(0, total)));
}

const running = new Map<string, Promise<void>>();

/** Schedules evaluation; duplicate requests for the same session coalesce. */
export function enqueueEvaluation(sessionId: string): Promise<void> {
  const existing = running.get(sessionId);
  if (existing) return existing;
  const job = new Promise<void>((resolve) => setImmediate(resolve))
    .then(() => runEvaluation(sessionId))
    .catch((err) => logger.error({ err, sessionId }, 'evaluation job crashed'))
    .finally(() => running.delete(sessionId));
  running.set(sessionId, job);
  return job;
}

/** Resolves when all queued evaluations have finished (used by tests and graceful shutdown). */
export async function waitForEvaluations() {
  while (running.size > 0) await Promise.allSettled([...running.values()]);
}

/** On startup, resume evaluations interrupted by a restart. */
export async function resumeInterruptedEvaluations() {
  const stale = await InterviewSession.find({ evaluationStatus: { $in: ['pending', 'running'] } }, { _id: 1 }).lean();
  for (const s of stale) {
    await InterviewSession.updateOne({ _id: s._id, evaluationStatus: 'running' }, { $set: { evaluationStatus: 'pending' } });
    enqueueEvaluation(s._id.toString());
  }
  if (stale.length) logger.info({ count: stale.length }, 'resumed pending evaluations');
}

export async function runEvaluation(sessionId: string): Promise<void> {
  // Claim the job atomically so only one worker evaluates a session.
  const session = await InterviewSession.findOneAndUpdate(
    { _id: sessionId, evaluationStatus: 'pending', status: { $in: ['completed', 'ended_early'] } },
    { $set: { evaluationStatus: 'running' } },
    { returnDocument: 'after' },
  );
  if (!session) return;
  const sid = session._id.toString();
  publish({ scope: 'session', sessionId: sid, event: 'session:processing', payload: { sessionId: sid, stage: 'evaluating' } });

  try {
    const [messages, analyses] = await Promise.all([
      InterviewMessage.find({ sessionId: session._id }).sort({ seq: 1 }),
      InterviewAnalysis.find({ sessionId: session._id }),
    ]);
    const analysisByQuestion = new Map(analyses.map((a) => [a.questionMessageId.toString(), a]));
    const questionMessages = messages.filter(
      (m) => m.role === 'interviewer' && (m.kind === 'question' || m.kind === 'follow_up'),
    );
    const qaPairs = buildQAPairs(messages);

    // Only answered, substantive questions are evaluated (clarification requests are excluded;
    // for re-asked questions the last asking with its answer represents the question).
    const byNumber = new Map<number, { pair: (typeof qaPairs)[number]; messageId: Types.ObjectId; analysis: (typeof analyses)[number] | undefined }>();
    qaPairs.forEach((pair, idx) => {
      const msg = questionMessages[idx]!;
      const analysis = analysisByQuestion.get(msg._id.toString());
      if (pair.answer === null) return;
      if (analysis && analysis.candidateIntent === 'clarification_request') return;
      byNumber.set(pair.questionNumber, { pair, messageId: msg._id, analysis });
    });
    const entries = [...byNumber.values()].sort((a, b) => a.pair.questionNumber - b.pair.questionNumber);

    if (entries.length === 0) {
      await InterviewSession.updateOne({ _id: session._id }, { $set: { evaluationStatus: 'skipped' } });
      publish({ scope: 'session', sessionId: sid, event: 'report:failed', payload: { sessionId: sid, message: 'No answered questions to evaluate' } });
      return;
    }

    const ctx: EvaluateCtx = {
      interview: interviewCtx(session),
      completed: session.status === 'completed',
      endReason: session.endReason ?? null,
      questionsAnswered: entries.length,
      maxQuestions: session.maxQuestions,
      coverage: session.plan.map((t) => ({ title: t.title, status: t.status })),
      qa: entries.map(({ pair, analysis }) => ({
        ...pair,
        analysis: analysis
          ? {
              understanding: analysis.understanding,
              quality: analysis.quality ?? 'adequate',
              scores: { ...(analysis.scores ?? {}) } as Record<string, number>,
              keyPointsCovered: analysis.keyPointsCovered,
              missingInformation: analysis.missingInformation,
              misconceptions: analysis.misconceptions,
              contradictions: analysis.contradictions ?? [],
            }
          : null,
      })),
    };
    const expectedNumbers = entries.map((e) => e.pair.questionNumber);
    const { system, user } = evaluatePrompt(ctx);
    const res = await generateStructured({
      operation: 'evaluate',
      schema: EvaluationSchema,
      system,
      user,
      model: env.OPENROUTER_MODEL,
      temperature: 0.2,
      maxTokens: 6000,
      repairAttempts: 2,
      latencyClass: 'evaluation',
      context: { userId: session.userId.toString(), sessionId: sid },
      validate: (out) => {
        const got = out.questionFeedback.map((q) => q.questionNumber).sort((a, b) => a - b);
        const missing = expectedNumbers.filter((n) => !got.includes(n));
        const extra = got.filter((n) => !expectedNumbers.includes(n));
        if (missing.length) return `questionFeedback is missing question numbers: ${missing.join(', ')}`;
        if (extra.length) return `questionFeedback contains unknown question numbers: ${extra.join(', ')}`;
        if (new Set(got).size !== got.length) return 'questionFeedback has duplicate question numbers';
        const noEvidence = Object.entries(out.dimensions).filter(([, d]) => d.evidence.length === 0).map(([k]) => k);
        if (noEvidence.length) return `Each dimension needs at least one evidence item from the transcript; missing for: ${noEvidence.join(', ')}`;
        return null;
      },
    });

    const out = res.data;
    const overallScore = computeOverallScore(out.dimensions);
    const entryByNumber = new Map(entries.map((e) => [e.pair.questionNumber, e]));
    const report = await InterviewReport.findOneAndUpdate(
      { sessionId: session._id },
      {
        $set: {
          userId: session.userId,
          overallScore,
          isPartial: session.status !== 'completed',
          dimensions: out.dimensions,
          summary: out.summary,
          strengths: out.strengths,
          weaknesses: out.weaknesses,
          missingInformation: out.missingInformation,
          questionFeedback: out.questionFeedback
            .sort((a, b) => a.questionNumber - b.questionNumber)
            .map((q) => {
              const e = entryByNumber.get(q.questionNumber)!;
              return {
                questionMessageId: e.messageId,
                questionNumber: q.questionNumber,
                question: e.pair.question,
                answer: e.pair.answer ?? '',
                answerSummary: q.answerSummary,
                score: q.score,
                feedback: q.feedback,
                idealAnswerPoints: q.idealAnswerPoints,
              };
            }),
          recommendations: out.recommendations,
          practiceTopics: out.practiceTopics,
          model: res.model,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );

    const updated = await InterviewSession.findOneAndUpdate(
      { _id: session._id },
      { $set: { evaluationStatus: 'completed', overallScore } },
      { returnDocument: 'after' },
    );
    publish({ scope: 'session', sessionId: sid, event: 'report:ready', payload: { sessionId: sid, overallScore: report.overallScore } });
    if (updated) publish({ scope: 'session', sessionId: sid, event: 'session:updated', payload: { session: serializeSession(updated) } });
  } catch (err) {
    logger.error({ err, sessionId: sid }, 'evaluation failed');
    await InterviewSession.updateOne({ _id: session._id }, { $set: { evaluationStatus: 'failed' } });
    publish({
      scope: 'session',
      sessionId: sid,
      event: 'report:failed',
      payload: { sessionId: sid, message: err instanceof AppError ? err.message : 'Evaluation failed' },
    });
  } finally {
    publish({ scope: 'session', sessionId: sid, event: 'session:processing', payload: { sessionId: sid, stage: 'idle' } });
  }
}

/** Explicit evaluation request (POST /sessions/:id/evaluate). */
export async function requestEvaluation(session: InterviewSessionDoc): Promise<InterviewSessionDoc> {
  if (session.status === 'created' || session.status === 'in_progress' || session.status === 'abandoned') {
    throw new AppError(409, 'EVALUATION_NOT_ALLOWED', 'Only finished interviews can be evaluated');
  }
  if (['pending', 'running', 'completed'].includes(session.evaluationStatus)) return session;

  if (session.status === 'ended_early') {
    const allow = await getSetting('evaluation.allowIncomplete');
    const min = await getSetting('evaluation.minAnsweredForPartial');
    const answered = await InterviewAnalysis.countDocuments({ sessionId: session._id, candidateIntent: { $in: ['answer', 'other'] } });
    if (!allow || answered < min) {
      throw new AppError(
        409,
        'EVALUATION_NOT_ALLOWED',
        allow
          ? `At least ${min} answered questions are required to evaluate an incomplete interview`
          : 'Evaluation of incomplete interviews is disabled',
      );
    }
  }
  const updated = await InterviewSession.findOneAndUpdate(
    { _id: session._id, evaluationStatus: { $in: ['none', 'failed', 'skipped'] } },
    { $set: { evaluationStatus: 'pending' } },
    { returnDocument: 'after' },
  );
  if (!updated) return (await InterviewSession.findById(session._id))!;
  enqueueEvaluation(updated._id.toString());
  return updated;
}

export async function getReport(session: InterviewSessionDoc) {
  const report = await InterviewReport.findOne({ sessionId: session._id });
  if (report) return { status: 'completed' as const, report: serializeReport(report) };
  if (['pending', 'running'].includes(session.evaluationStatus)) return { status: session.evaluationStatus };
  if (session.evaluationStatus === 'failed') {
    throw new AppError(409, 'EVALUATION_FAILED', 'The evaluation failed. Request it again to retry.', undefined, true);
  }
  if (session.status === 'created' || session.status === 'in_progress') {
    throw new AppError(409, 'REPORT_NOT_AVAILABLE', 'The interview has not finished yet');
  }
  throw new AppError(
    409,
    'REPORT_NOT_AVAILABLE',
    'No report is available for this interview (it ended before enough questions were answered, or evaluation of incomplete interviews is disabled).',
  );
}
