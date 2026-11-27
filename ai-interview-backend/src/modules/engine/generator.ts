import { generateStructured } from '../ai/llmClient.js';
import { findRepetition, normaliseText } from './repetition.js';
import {
  closingPrompt,
  openingPrompt,
  turnPrompt,
  type InterviewCtx,
  type TopicCtx,
  type TurnCtx,
} from './prompts.js';
import { ClosingSchema, TurnSchema, type TurnOutput } from './schemas.js';

interface CallOpts {
  model?: string;
  userId: string;
  sessionId: string;
  deadline?: number;
}

const QUESTION_MARKS = /[?？؟]/g;

/**
 * Structural checks applied to every user-facing question turn:
 * - the core question appears inside the spoken message (so what is shown == what is asked)
 * - exactly one question (at most one question mark in the core question, at most two in the
 *   message to allow a rhetorical acknowledgement)
 * - not a repeat of any previously asked question
 */
export function validateTurn(turn: TurnOutput, previousQuestions: string[], opts: { allowSimilarTo?: string } = {}) {
  const msg = normaliseText(turn.message);
  const q = normaliseText(turn.question);
  if (!q) return '"question" must not be empty';
  if (!msg.includes(q)) return '"question" must appear verbatim inside "message"';
  const qMarks = (turn.question.match(QUESTION_MARKS) ?? []).length;
  if (qMarks > 1) return 'Ask exactly one question: "question" contains more than one question';
  const mMarks = (turn.message.match(QUESTION_MARKS) ?? []).length;
  if (mMarks > 2) return 'Ask exactly one question: "message" contains several questions';
  const pool = opts.allowSimilarTo ? previousQuestions.filter((p) => p !== opts.allowSimilarTo) : previousQuestions;
  const rep = findRepetition(turn.question, pool);
  if (rep) {
    return `The question repeats a previously asked question ("${rep.question}"). Ask a genuinely different question.`;
  }
  return null;
}

export async function generateOpening(
  interview: InterviewCtx,
  plan: TopicCtx[],
  firstTopic: TopicCtx,
  difficultyLevel: number,
  opts: CallOpts,
) {
  const { system, user } = openingPrompt(interview, plan, firstTopic, difficultyLevel);
  const res = await generateStructured({
    operation: 'opening',
    schema: TurnSchema,
    system,
    user,
    model: opts.model,
    temperature: 0.7,
    deadline: opts.deadline,
    context: { userId: opts.userId, sessionId: opts.sessionId },
    validate: (t) => validateTurn(t, []),
  });
  return { turn: res.data, model: res.model };
}

export async function generateTurn(ctx: TurnCtx, opts: CallOpts) {
  const { system, user } = turnPrompt(ctx);
  const res = await generateStructured({
    operation: 'turn',
    schema: TurnSchema,
    system,
    user,
    model: opts.model,
    temperature: 0.6,
    repairAttempts: 2,
    deadline: opts.deadline,
    context: { userId: opts.userId, sessionId: opts.sessionId },
    validate: (t) =>
      validateTurn(t, ctx.previousQuestions, ctx.action === 'clarify' ? { allowSimilarTo: ctx.lastQuestion } : {}),
  });
  return { turn: res.data, model: res.model };
}

export async function generateClosing(interview: InterviewCtx, reason: string, lastAnswer: string, opts: CallOpts) {
  const { system, user } = closingPrompt(interview, reason, lastAnswer);
  const res = await generateStructured({
    operation: 'closing',
    schema: ClosingSchema,
    system,
    user,
    model: opts.model,
    temperature: 0.6,
    deadline: opts.deadline,
    context: { userId: opts.userId, sessionId: opts.sessionId },
    validate: (c) => ((c.message.match(QUESTION_MARKS) ?? []).length > 0 ? 'The closing must not ask any question' : null),
  });
  return { message: res.data.message, model: res.model };
}
