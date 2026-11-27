/**
 * Interview orchestrator: the ONLY component that changes interview state.
 *
 * Invariants:
 * - One turn per session at a time (turn lock).
 * - A question message is persisted and `questionCount` incremented in the same transaction,
 *   only after every AI step succeeded. Provider failures leave state untouched apart from the
 *   persisted candidate answer, which is resumed on retry (same Idempotency-Key or /retry).
 * - `questionCount < maxQuestions` is enforced inside the commit's filter, not only in code.
 * - Every answer gets exactly one interviewer reply (unique replyToMessageId, replyState guard).
 */
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { withTransaction } from '../../lib/db.js';
import { AppError, Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { isObjectId } from '../../lib/util.js';
import { InterviewAnalysis } from '../../models/InterviewAnalysis.js';
import { InterviewMessage, serializeMessage, type InterviewMessageDoc } from '../../models/InterviewMessage.js';
import {
  InterviewSession,
  serializeSession,
  type EvaluationStatus,
  type InterviewSessionDoc,
} from '../../models/InterviewSession.js';
import { publish } from '../../realtime/events.js';
import { enqueueEvaluation } from '../evaluation/evaluation.service.js';
import { getSetting } from '../settings/settings.service.js';
import { acquireTurnLock, isLocked, releaseTurnLock, startLockHeartbeat } from '../sessions/sessionLock.js';
import { normaliseTranscript } from '../voice/transcript.js';
import { DIFFICULTY_INFO, DIFFICULTY_LEVEL_DESCRIPTIONS } from './catalog.js';
import { buildQAPairs, interviewCtx, minutesRemaining, previousQuestions, topicCtx } from './context.js';
import { generateClosing, generateOpening, generateTurn } from './generator.js';
import { planInterview } from './planner.js';
import { allowedReplyActions, decide, type Decision, type PolicyTopic } from './policy.js';
import { respondToAnswer } from './responder.js';
import { TurnRecordSchema, type AnalysisOutput, type TurnRecord } from './schemas.js';

const busy = () =>
  Errors.conflict('SESSION_BUSY', 'The interviewer is still processing the previous turn. Please wait.', undefined, true);
const notActive = (status: string) =>
  Errors.conflict('SESSION_NOT_ACTIVE', `The interview is not in progress (status: ${status})`);

export interface SessionState {
  session: ReturnType<typeof serializeSession>;
  messages: ReturnType<typeof serializeMessage>[];
}

export interface TurnResult {
  session: ReturnType<typeof serializeSession>;
  answer: ReturnType<typeof serializeMessage>;
  interviewerMessage: ReturnType<typeof serializeMessage>;
  completed: boolean;
}

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------
export async function loadOwnedSession(userId: string, sessionId: string): Promise<InterviewSessionDoc> {
  if (!isObjectId(sessionId)) throw Errors.notFound('Interview session');
  const session = await InterviewSession.findOne({ _id: sessionId, userId });
  // Same 404 for "missing" and "not yours" so ids cannot be probed.
  if (!session) throw Errors.notFound('Interview session');
  return session;
}

async function stateOf(session: InterviewSessionDoc): Promise<SessionState> {
  const messages = await InterviewMessage.find({ sessionId: session._id }).sort({ seq: 1 });
  return { session: serializeSession(session), messages: messages.map(serializeMessage) };
}

/** Every interview call uses the configured OpenRouter model. No per-call substitution. */
function interviewModel() {
  return env.OPENROUTER_MODEL;
}

function hashRequest(questionMessageId: string, content: string) {
  return createHash('sha256').update(`${questionMessageId}\n${content}`).digest('hex');
}

/** Whether a session that ends now should be evaluated. */
async function evaluationEligibility(
  completedNaturally: boolean,
  answeredCount: number,
): Promise<EvaluationStatus> {
  if (answeredCount === 0) return 'skipped';
  if (completedNaturally) return 'pending';
  const allow = await getSetting('evaluation.allowIncomplete');
  const min = await getSetting('evaluation.minAnsweredForPartial');
  return allow && answeredCount >= min ? 'pending' : 'skipped';
}

async function countSubstantiveAnswers(sessionId: Types.ObjectId) {
  return InterviewAnalysis.countDocuments({ sessionId, candidateIntent: { $in: ['answer', 'other'] } });
}

/** Plain copy of the coverage plan (never spread Mongoose subdocuments directly). */
function plainPlan(session: InterviewSessionDoc): PolicyTopic[] {
  return session.plan.map((t) => ({
    id: t.id,
    title: t.title,
    description: t.description ?? '',
    priority: t.priority ?? 3,
    targetQuestions: t.targetQuestions ?? 1,
    status: t.status as PolicyTopic['status'],
    questionsAsked: t.questionsAsked ?? 0,
    followUpsAsked: t.followUpsAsked ?? 0,
  }));
}

function emitState(session: InterviewSessionDoc, message?: InterviewMessageDoc) {
  const sessionId = session._id.toString();
  if (message) publish({ scope: 'session', sessionId, event: 'session:message', payload: { sessionId, message: serializeMessage(message) } });
  publish({ scope: 'session', sessionId, event: 'session:updated', payload: { session: serializeSession(session) } });
  publish({ scope: 'session', sessionId, event: 'session:processing', payload: { sessionId, stage: 'idle' } });
}

function emitStage(sessionId: string, stage: string) {
  publish({ scope: 'session', sessionId, event: 'session:processing', payload: { sessionId, stage } });
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------
/** Closes sessions abandoned past their end time (lazy expiry, run on read). */
export async function expireIfStale(session: InterviewSessionDoc): Promise<InterviewSessionDoc> {
  if (session.status !== 'in_progress' || !session.endsAt) return session;
  if (Date.now() < session.endsAt.getTime() + env.SESSION_EXPIRY_GRACE_MS || isLocked(session)) return session;
  const answered = await countSubstantiveAnswers(session._id);
  const evaluationStatus = await evaluationEligibility(false, answered);
  const updated = await InterviewSession.findOneAndUpdate(
    { _id: session._id, status: 'in_progress', $or: [{ lock: null }, { 'lock.expiresAt': { $lte: new Date() } }] },
    {
      $set: {
        status: 'ended_early',
        endReason: 'timed_out',
        completedAt: new Date(),
        pendingQuestionMessageId: null,
        evaluationStatus,
        plan: closePlan(plainPlan(session), false),
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) return (await InterviewSession.findById(session._id)) ?? session;
  if (evaluationStatus === 'pending') enqueueEvaluation(updated._id.toString());
  return updated;
}

export async function getSessionState(userId: string, sessionId: string): Promise<SessionState> {
  const session = await expireIfStale(await loadOwnedSession(userId, sessionId));
  return stateOf(session);
}

// ---------------------------------------------------------------------------------------------
// Start: plan + greeting + first question
// ---------------------------------------------------------------------------------------------
export async function startInterview(userId: string, sessionId: string, idempotencyKey: string): Promise<SessionState> {
  const session = await loadOwnedSession(userId, sessionId);
  // Starting is idempotent: once started, return the authoritative state.
  if (session.status !== 'created') return stateOf(session);

  const lock = await acquireTurnLock({ _id: session._id, userId, status: 'created' }, 'planning');
  if (!lock) {
    const fresh = await loadOwnedSession(userId, sessionId);
    if (fresh.status !== 'created') return stateOf(fresh);
    throw busy();
  }
  const { token } = lock;
  const stopHeartbeat = startLockHeartbeat(session._id, token);
  const sid = session._id.toString();
  try {
    emitStage(sid, 'planning');
    const ictx = interviewCtx(session);
    const callOpts = { model: interviewModel(), userId, sessionId: sid, deadline: Date.now() + env.TURN_DEADLINE_MS };

    const { topics } = await planInterview(ictx, callOpts);
    const first = topics[0]!;
    const baseLevel = DIFFICULTY_INFO[session.config.difficulty].level;
    emitStage(sid, 'generating');
    const { turn, model: usedModel } = await generateOpening(ictx, topics, first, baseLevel, callOpts);

    const { updated, message } = await withTransaction(async (tx) => {
      const now = new Date();
      const messageId = new Types.ObjectId();
      const updated = await InterviewSession.findOneAndUpdate(
        { _id: session._id, 'lock.token': token, status: 'created' },
        {
          $set: {
            status: 'in_progress',
            startedAt: now,
            endsAt: new Date(now.getTime() + session.durationMinutes * 60_000),
            plan: topics.map((t) => ({
              ...t,
              status: t.id === first.id ? 'in_progress' : 'pending',
              questionsAsked: t.id === first.id ? 1 : 0,
              followUpsAsked: 0,
            })),
            currentTopicId: first.id,
            baseDifficultyLevel: baseLevel,
            difficultyLevel: baseLevel,
            questionCount: 1,
            pendingQuestionMessageId: messageId,
            startIdempotencyKey: idempotencyKey,
            lock: null,
          },
          $inc: { messageSeq: 1 },
        },
        { returnDocument: 'after', session: tx },
      );
      if (!updated) throw busy();
      const [message] = await InterviewMessage.create(
        [
          {
            _id: messageId,
            sessionId: session._id,
            userId: session.userId,
            seq: updated.messageSeq,
            role: 'interviewer',
            kind: 'question',
            content: turn.message,
            question: turn.question,
            questionNumber: 1,
            topicId: first.id,
            model: usedModel,
          },
        ],
        { session: tx },
      );
      return { updated, message: message! };
    });

    emitState(updated, message);
    return { session: serializeSession(updated), messages: [serializeMessage(message)] };
  } catch (err) {
    await releaseTurnLock(session._id, token);
    emitStage(sid, 'idle');
    logger.warn({ err, sessionId: sid }, 'failed to start interview');
    throw err;
  } finally {
    stopHeartbeat();
  }
}

// ---------------------------------------------------------------------------------------------
// Answer → analyse → decide → generate → commit
// ---------------------------------------------------------------------------------------------
export interface AnswerInput {
  questionMessageId: string;
  content: string;
  inputMode: 'text' | 'voice';
}

async function replay(answer: InterviewMessageDoc): Promise<TurnResult> {
  const [session, reply] = await Promise.all([
    InterviewSession.findById(answer.sessionId),
    InterviewMessage.findById(answer.replyMessageId),
  ]);
  if (!session || !reply) throw new AppError(500, 'INTERNAL_ERROR', 'Inconsistent turn state');
  return {
    session: serializeSession(session),
    answer: serializeMessage(answer),
    interviewerMessage: serializeMessage(reply),
    completed: session.status !== 'in_progress',
  };
}

export async function submitAnswer(
  userId: string,
  sessionId: string,
  input: AnswerInput,
  idempotencyKey: string,
): Promise<TurnResult> {
  const session = await loadOwnedSession(userId, sessionId);
  const content = normaliseTranscript(input.content, input.inputMode);
  if (!content) throw Errors.validation([{ path: 'content', message: 'Answer must not be empty' }]);
  const requestHash = hashRequest(input.questionMessageId, content);

  // Idempotency: same key → same result (or resume if the earlier attempt failed mid-turn).
  const existing = await InterviewMessage.findOne({ sessionId: session._id, idempotencyKey });
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different answer');
    }
    if (existing.replyState === 'replied') return replay(existing);
    return resumePendingAnswer(userId, session, existing);
  }

  if (session.status !== 'in_progress') throw notActive(session.status);
  if (session.pendingQuestionMessageId?.toString() !== input.questionMessageId) {
    throw Errors.conflict('QUESTION_MISMATCH', 'This question is no longer awaiting an answer', {
      pendingQuestionMessageId: session.pendingQuestionMessageId?.toString() ?? null,
    });
  }

  const lock = await acquireTurnLock(
    { _id: session._id, status: 'in_progress', pendingQuestionMessageId: session.pendingQuestionMessageId },
    'analyzing',
  );
  if (!lock) {
    const again = await InterviewMessage.findOne({ sessionId: session._id, idempotencyKey });
    if (again?.replyState === 'replied' && again.requestHash === requestHash) return replay(again);
    const fresh = await loadOwnedSession(userId, sessionId);
    if (isLocked(fresh)) throw busy();
    if (fresh.status !== 'in_progress') throw notActive(fresh.status);
    throw Errors.conflict('QUESTION_MISMATCH', 'This question is no longer awaiting an answer');
  }
  const { token } = lock;

  let answer: InterviewMessageDoc;
  try {
    answer = await withTransaction(async (tx) => {
      const prior = await InterviewMessage.findOne({ replyToMessageId: session.pendingQuestionMessageId }).session(tx);
      if (prior) {
        throw new AppError(
          409,
          'ANSWER_PENDING',
          'An earlier answer to this question is awaiting the interviewer. Retry it instead of submitting a new one.',
          { answerMessageId: prior._id.toString() },
          true,
        );
      }
      const s = await InterviewSession.findOneAndUpdate(
        { _id: session._id, 'lock.token': token },
        { $inc: { messageSeq: 1 } },
        { returnDocument: 'after', session: tx },
      );
      if (!s) throw busy();
      const [m] = await InterviewMessage.create(
        [
          {
            sessionId: session._id,
            userId: session.userId,
            seq: s.messageSeq,
            role: 'candidate',
            kind: 'answer',
            content,
            replyToMessageId: session.pendingQuestionMessageId,
            replyState: 'awaiting_reply',
            inputMode: input.inputMode,
            idempotencyKey,
            requestHash,
          },
        ],
        { session: tx },
      );
      return m!;
    });
  } catch (err) {
    await releaseTurnLock(session._id, token);
    throw err;
  }

  publish({
    scope: 'session',
    sessionId,
    event: 'session:message',
    payload: { sessionId, message: serializeMessage(answer) },
  });
  return runTurn(lock.session, answer, token);
}

/** Resumes an answer whose interviewer reply failed earlier (provider error, crash). */
async function resumePendingAnswer(userId: string, session: InterviewSessionDoc, answer: InterviewMessageDoc) {
  if (session.status !== 'in_progress') throw notActive(session.status);
  if (session.pendingQuestionMessageId?.toString() !== answer.replyToMessageId?.toString()) {
    throw Errors.conflict('QUESTION_MISMATCH', 'This answer no longer matches the pending question');
  }
  const lock = await acquireTurnLock(
    { _id: session._id, status: 'in_progress', pendingQuestionMessageId: answer.replyToMessageId },
    'analyzing',
  );
  if (!lock) {
    const fresh = await InterviewMessage.findById(answer._id);
    if (fresh?.replyState === 'replied') return replay(fresh);
    throw busy();
  }
  return runTurn(lock.session, answer, lock.token);
}

/** POST /sessions/:id/retry: resume the pending answer without needing its Idempotency-Key. */
export async function retryPendingTurn(userId: string, sessionId: string): Promise<TurnResult> {
  const session = await loadOwnedSession(userId, sessionId);
  if (session.status !== 'in_progress' || !session.pendingQuestionMessageId) throw notActive(session.status);
  const answer = await InterviewMessage.findOne({
    replyToMessageId: session.pendingQuestionMessageId,
    replyState: 'awaiting_reply',
  });
  if (!answer) throw Errors.conflict('QUESTION_MISMATCH', 'There is no pending answer to retry');
  return resumePendingAnswer(userId, session, answer);
}

function closePlan(plan: PolicyTopic[], coverageComplete: boolean): PolicyTopic[] {
  return plan.map((t) => ({
    ...t,
    status:
      t.status === 'in_progress'
        ? 'covered'
        : t.status === 'pending' && !coverageComplete
          ? 'skipped'
          : t.status,
  }));
}

function nextPlan(plan: PolicyTopic[], currentTopicId: string | null, decision: Decision): PolicyTopic[] {
  const copy = plan.map((t) => ({ ...t }));
  const current = copy.find((t) => t.id === currentTopicId);
  switch (decision.action) {
    case 'follow_up':
      if (current) {
        current.questionsAsked += 1;
        current.followUpsAsked += 1;
      }
      return copy;
    case 'next_topic': {
      if (current) current.status = 'covered';
      const target = copy.find((t) => t.id === decision.topicId);
      if (target) {
        target.status = 'in_progress';
        target.questionsAsked += 1;
      }
      return copy;
    }
    case 'close':
      return closePlan(copy, decision.closeReason === 'coverage_complete');
    case 'clarify':
    default:
      return copy;
  }
}

async function runTurn(lockedSession: InterviewSessionDoc, answer: InterviewMessageDoc, token: string): Promise<TurnResult> {
  const session = lockedSession;
  const sid = session._id.toString();
  const userId = session.userId.toString();
  const stopHeartbeat = startLockHeartbeat(session._id, token);
  const turnStarted = Date.now();
  try {
    const messages = await InterviewMessage.find({ sessionId: session._id }).sort({ seq: 1 });
    const question = messages.find((m) => m._id.equals(answer.replyToMessageId!));
    if (!question) throw new AppError(500, 'INTERNAL_ERROR', 'Question for answer not found');

    const ictx = interviewCtx(session);
    const plan = topicCtx(session);
    const currentTopic = plan.find((t) => t.id === session.currentTopicId) ?? null;
    const qa = buildQAPairs(messages);
    const questionText = question.question ?? question.content;
    const answered = qa.filter((p) => p.answer !== null && p.question !== questionText);
    const maxFollowUpsPerTopic = await getSetting('interview.maxFollowUpsPerTopic');
    const callOpts = { model: interviewModel(), userId, sessionId: sid, deadline: Date.now() + env.TURN_DEADLINE_MS };

    const clarificationsOnCurrentQuestion =
      messages.filter(
        (m) => m.role === 'interviewer' && m.kind !== 'closing' && m.questionNumber === question.questionNumber,
      ).length - 1;
    const policyState = {
      questionCount: session.questionCount,
      maxQuestions: session.maxQuestions,
      now: new Date(),
      endsAt: session.endsAt ?? new Date(Date.now() + session.durationMinutes * 60_000),
      plan: plainPlan(session),
      currentTopicId: session.currentTopicId ?? null,
      difficultyLevel: session.difficultyLevel,
      baseDifficultyLevel: session.baseDifficultyLevel,
      consecutiveNonAnswers: session.consecutiveNonAnswers,
      clarificationsOnCurrentQuestion,
      maxFollowUpsPerTopic,
    };
    const priorQuestions = previousQuestions(messages);

    // 1. ONE model call: internal analysis + next move + candidate-facing reply.
    emitStage(sid, 'analyzing');
    const responded = await respondToAnswer(
      {
        interview: ictx,
        plan,
        currentTopic,
        question: { number: question.questionNumber ?? 0, kind: question.kind as 'question' | 'follow_up', text: questionText },
        answer: answer.content,
        inputMode: (answer.inputMode as 'text' | 'voice') ?? 'text',
        // Bounded history: the whole current topic, plus the most recent other exchanges.
        topicHistory: answered.filter((p) => p.topicId === session.currentTopicId),
        earlierTranscript: answered.filter((p) => p.topicId !== session.currentTopicId).slice(-6),
        questionsAsked: session.questionCount,
        maxQuestions: session.maxQuestions,
        minutesRemaining: minutesRemaining(session),
        followUpsOnCurrentTopic: currentTopic?.followUpsAsked ?? 0,
        maxFollowUpsPerTopic,
        difficultyLevel: session.difficultyLevel,
        allowedActions: allowedReplyActions(policyState),
        nextTopicOptions: plan.filter((t) => t.status === 'pending' && t.id !== session.currentTopicId),
        previousQuestions: priorQuestions,
        nextQuestionNumber: session.questionCount + 1,
        difficultyDescription: DIFFICULTY_LEVEL_DESCRIPTIONS[session.difficultyLevel] ?? '',
      },
      callOpts,
    );
    const { analysis } = responded;
    const analysisModel = responded.model;

    // 2. Deterministic decision (authoritative; the model only recommends).
    const decision = decide(policyState, analysis);
    const proposed = responded.reply;
    const agrees =
      decision.action === proposed.action &&
      (decision.action === 'close' || decision.topicId === proposed.topicId);
    logger.info(
      { sessionId: sid, decision: decision.action, reason: decision.reason, overridden: decision.overridden, singleCall: agrees },
      'turn decision',
    );

    // 3. User-facing turn: normally the reply from the same call; regenerate only on a policy override.
    let reply: { content: string; question: string | null; kind: 'question' | 'follow_up' | 'closing'; questionNumber: number | null; topicId: string | null; model: string };
    const kindFor = (action: Decision['action']) =>
      action === 'follow_up' ? 'follow_up' : action === 'clarify' ? (question.kind as 'question' | 'follow_up') : 'question';
    if (agrees && decision.action === 'close') {
      reply = { content: proposed.message, question: null, kind: 'closing', questionNumber: null, topicId: null, model: responded.model };
    } else if (agrees) {
      reply = {
        content: proposed.message,
        question: proposed.question,
        kind: kindFor(decision.action),
        questionNumber: decision.action === 'clarify' ? question.questionNumber! : session.questionCount + 1,
        topicId: decision.topicId,
        model: responded.model,
      };
    } else if (decision.action === 'close') {
      emitStage(sid, 'generating');
      const closing = await generateClosing(ictx, decision.closeReason ?? 'completed', answer.content, callOpts);
      reply = { content: closing.message, question: null, kind: 'closing', questionNumber: null, topicId: null, model: closing.model };
    } else {
      emitStage(sid, 'generating');
      const target = plan.find((t) => t.id === decision.topicId)!;
      const questionNumber = decision.action === 'clarify' ? question.questionNumber! : session.questionCount + 1;
      const { turn, model: turnModel } = await generateTurn(
        {
          interview: ictx,
          action: decision.action,
          targetTopic: { id: target.id, title: target.title, description: target.description },
          followUpFocus: decision.followUpFocus,
          difficultyLevel: decision.difficultyLevel,
          lastQuestion: questionText,
          lastAnswer: answer.content,
          answerUnderstanding: analysis.understanding,
          missingInformation: analysis.missingInformation,
          contradictions: analysis.contradictions,
          previousQuestions: priorQuestions,
          questionNumber,
          maxQuestions: session.maxQuestions,
          isFinalQuestion: decision.action !== 'clarify' && questionNumber === session.maxQuestions,
        },
        callOpts,
      );
      reply = { content: turn.message, question: turn.question, kind: kindFor(decision.action), questionNumber, topicId: target.id, model: turnModel };
    }

    // 4. Atomic commit.
    let evaluationStatus: EvaluationStatus | null = null;
    if (decision.action === 'close') {
      const substantive = (await countSubstantiveAnswers(session._id)) + (['answer', 'other'].includes(analysis.candidateIntent) ? 1 : 0);
      evaluationStatus = await evaluationEligibility(decision.closeReason !== 'candidate_requested_end', substantive);
    }
    const { updated, message } = await commitTurn(session, answer, question, token, analysis, analysisModel, decision, reply, evaluationStatus);

    emitState(updated, message);
    logger.info({ sessionId: sid, turnMs: Date.now() - turnStarted, kind: reply.kind }, 'turn completed');
    if (updated.evaluationStatus === 'pending') enqueueEvaluation(sid);
    const freshAnswer = (await InterviewMessage.findById(answer._id)) ?? answer;
    return {
      session: serializeSession(updated),
      answer: serializeMessage(freshAnswer),
      interviewerMessage: serializeMessage(message),
      completed: updated.status !== 'in_progress',
    };
  } catch (err) {
    await releaseTurnLock(session._id, token);
    emitStage(sid, 'idle');
    logger.warn({ err, sessionId: sid }, 'turn failed; answer preserved for retry');
    throw err;
  } finally {
    stopHeartbeat();
  }
}

async function commitTurn(
  session: InterviewSessionDoc,
  answer: InterviewMessageDoc,
  question: InterviewMessageDoc,
  token: string,
  analysis: AnalysisOutput,
  analysisModel: string,
  decision: Decision,
  reply: { content: string; question: string | null; kind: 'question' | 'follow_up' | 'closing'; questionNumber: number | null; topicId: string | null; model: string },
  evaluationStatus: EvaluationStatus | null,
) {
  return withTransaction(async (tx) => {
    const now = new Date();
    const messageId = new Types.ObjectId();
    const filter: Record<string, unknown> = {
      _id: session._id,
      'lock.token': token,
      status: 'in_progress',
      pendingQuestionMessageId: question._id,
    };
    const set: Record<string, unknown> = {
      lock: null,
      difficultyLevel: decision.difficultyLevel,
      consecutiveNonAnswers: decision.consecutiveNonAnswers,
      plan: nextPlan(plainPlan(session), session.currentTopicId ?? null, decision),
    };
    const inc: Record<string, number> = { messageSeq: 1 };

    if (decision.action === 'close') {
      set.status = decision.closeReason === 'candidate_requested_end' ? 'ended_early' : 'completed';
      set.endReason = decision.closeReason;
      set.completedAt = now;
      set.pendingQuestionMessageId = null;
      set.evaluationStatus = evaluationStatus ?? 'skipped';
    } else {
      set.pendingQuestionMessageId = messageId;
      set.currentTopicId = decision.topicId;
      if (decision.action !== 'clarify') {
        inc.questionCount = 1;
        // DB-level question-limit enforcement.
        filter.questionCount = { $lt: session.maxQuestions };
      }
    }

    const updated = await InterviewSession.findOneAndUpdate(filter, { $set: set, $inc: inc }, { returnDocument: 'after', session: tx });
    if (!updated) throw busy();

    const [message] = await InterviewMessage.create(
      [
        {
          _id: messageId,
          sessionId: session._id,
          userId: session.userId,
          seq: updated.messageSeq,
          role: 'interviewer',
          kind: reply.kind,
          content: reply.content,
          question: reply.question,
          questionNumber: reply.questionNumber,
          topicId: reply.topicId,
          model: reply.model,
        },
      ],
      { session: tx },
    );

    await InterviewAnalysis.create(
      [
        {
          sessionId: session._id,
          userId: session.userId,
          questionMessageId: question._id,
          answerMessageId: answer._id,
          questionNumber: question.questionNumber ?? 0,
          topicId: question.topicId,
          understanding: analysis.understanding,
          candidateIntent: analysis.candidateIntent,
          scores: analysis.scores,
          quality: analysis.quality,
          keyPointsCovered: analysis.keyPointsCovered,
          missingInformation: analysis.missingInformation,
          misconceptions: analysis.misconceptions,
          contradictions: analysis.contradictions,
          recommendation: analysis.recommendation,
          decision: {
            action: decision.action,
            topicId: decision.topicId,
            reason: decision.reason,
            difficultyLevel: decision.difficultyLevel,
            followUpFocus: decision.followUpFocus,
            overridden: decision.overridden,
          },
          turn: buildTurnRecord(analysis, decision, reply.content),
          replyMessageId: messageId,
          model: analysisModel,
        },
      ],
      { session: tx },
    );

    const marked = await InterviewMessage.updateOne(
      { _id: answer._id, replyState: 'awaiting_reply' },
      { $set: { replyState: 'replied', replyMessageId: messageId } },
      { session: tx },
    );
    if (marked.modifiedCount !== 1) throw busy();

    return { updated, message: message! };
  });
}

/** The spec-shaped structured record of one turn. `response` is the exact reply content. */
export function buildTurnRecord(analysis: AnalysisOutput, decision: Decision, response: string): TurnRecord {
  return TurnRecordSchema.parse({
    analysis: {
      relevance: analysis.scores.relevance,
      completeness: analysis.scores.completeness,
      clarity: analysis.scores.clarity,
      missingInformation: analysis.missingInformation,
      needsFollowUp: analysis.recommendation.action === 'follow_up',
    },
    decision: decision.action,
    topic: decision.topicId,
    response,
    isComplete: decision.action === 'close',
  });
}

// ---------------------------------------------------------------------------------------------
// Complete (candidate ends the interview)
// ---------------------------------------------------------------------------------------------
export async function completeInterview(userId: string, sessionId: string, reason?: string): Promise<SessionState> {
  const session = await loadOwnedSession(userId, sessionId);
  if (session.status === 'created') {
    const updated = await InterviewSession.findOneAndUpdate(
      { _id: session._id, status: 'created', $or: [{ lock: null }, { 'lock.expiresAt': { $lte: new Date() } }] },
      { $set: { status: 'abandoned', endReason: reason ?? 'candidate_ended', completedAt: new Date(), evaluationStatus: 'skipped' } },
      { returnDocument: 'after' },
    );
    if (!updated) throw busy();
    emitState(updated);
    return stateOf(updated);
  }
  if (session.status !== 'in_progress') return stateOf(session);

  const lock = await acquireTurnLock({ _id: session._id, status: 'in_progress' }, 'ending');
  if (!lock) {
    const fresh = await loadOwnedSession(userId, sessionId);
    if (fresh.status !== 'in_progress') return stateOf(fresh);
    throw busy();
  }
  try {
    const answered = await countSubstantiveAnswers(session._id);
    const evaluationStatus = await evaluationEligibility(false, answered);
    const updated = await InterviewSession.findOneAndUpdate(
      { _id: session._id, 'lock.token': lock.token },
      {
        $set: {
          status: 'ended_early',
          endReason: reason ? `candidate_ended: ${reason}` : 'candidate_ended',
          completedAt: new Date(),
          pendingQuestionMessageId: null,
          evaluationStatus,
          plan: closePlan(plainPlan(lock.session), false),
          lock: null,
        },
      },
      { returnDocument: 'after' },
    );
    if (!updated) throw busy();
    emitState(updated);
    if (evaluationStatus === 'pending') enqueueEvaluation(sessionId);
    return stateOf(updated);
  } catch (err) {
    await releaseTurnLock(session._id, lock.token);
    throw err;
  }
}
