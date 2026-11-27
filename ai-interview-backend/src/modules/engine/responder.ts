import { generateStructured } from '../ai/llmClient.js';
import { validateTurn } from './generator.js';
import { shouldReask } from './policy.js';
import { respondPrompt, type RespondCtx } from './prompts.js';
import { RespondSchema, type AnalysisOutput, type RespondOutput } from './schemas.js';

const QUESTION_MARKS = /[?？؟]/g;

export interface RespondResult {
  analysis: AnalysisOutput;
  reply: RespondOutput['reply'];
  model: string;
  latencyMs: number;
}

/** Semantic checks on the combined output. A message here triggers one repair re-prompt. */
export function validateRespond(out: RespondOutput, ctx: RespondCtx): string | null {
  const { analysis, reply } = out;
  if (!ctx.allowedActions.includes(reply.action)) {
    return `reply.action "${reply.action}" is not allowed now; choose one of ${JSON.stringify(ctx.allowedActions)}`;
  }
  const intent = analysis.candidateIntent;
  if (intent === 'stop_request' && reply.action !== 'close') {
    return 'The candidate asked to stop: reply.action must be "close"';
  }
  const reask = shouldReask(analysis);
  if (reask && ctx.allowedActions.includes('clarify') && reply.action !== 'clarify') {
    return intent === 'clarification_request'
      ? 'The candidate asked for clarification: reply.action must be "clarify"'
      : 'The latest reply is not a real answer (quality "no_answer"): reply.action must be "clarify" (politely re-ask the same question)';
  }
  if (reply.action === 'clarify' && !reask) {
    return '"clarify" is only allowed when the candidate asked for clarification or gave no real answer (quality "no_answer")';
  }
  if (reply.action === 'follow_up' && !analysis.recommendation.followUpFocus) {
    return 'analysis.recommendation.followUpFocus is required when reply.action is "follow_up"';
  }
  if (reply.action === 'next_topic' && !ctx.nextTopicOptions.some((t) => t.id === reply.topicId)) {
    return `reply.topicId must be one of ${JSON.stringify(ctx.nextTopicOptions.map((t) => t.id))} for "next_topic"`;
  }
  if (reply.action === 'close') {
    if ((reply.message.match(QUESTION_MARKS) ?? []).length > 0) return 'A closing message must not ask any question';
    return null;
  }
  if (!reply.question) return '"reply.question" is required unless reply.action is "close"';
  return validateTurn(
    { message: reply.message, question: reply.question },
    ctx.previousQuestions,
    reply.action === 'clarify' ? { allowSimilarTo: ctx.question.text } : {},
  );
}

/**
 * ONE model call per candidate answer: internal analysis + next move + candidate-facing reply.
 * The analysis recommendation is aligned with the chosen reply so the deterministic policy
 * (`decide`) normally confirms it; the orchestrator only makes a second call if policy overrides.
 */
export async function respondToAnswer(
  ctx: RespondCtx,
  opts: { model?: string; userId: string; sessionId: string; deadline?: number },
): Promise<RespondResult> {
  const { system, user } = respondPrompt(ctx);
  const res = await generateStructured({
    operation: 'respond',
    schema: RespondSchema,
    system,
    user,
    model: opts.model,
    temperature: 0.4,
    maxTokens: 3000,
    repairAttempts: 2,
    deadline: opts.deadline,
    context: { userId: opts.userId, sessionId: opts.sessionId },
    validate: (out) => validateRespond(out, ctx),
  });
  const { analysis, reply } = res.data;
  if (reply.action !== 'close') reply.topicId = reply.action === 'next_topic' ? reply.topicId : (ctx.currentTopic?.id ?? null);
  else reply.topicId = null;
  if (reply.action === 'close') reply.question = null;

  // Keep the internal recommendation consistent with the reply (it drives `decide`).
  const rec = analysis.recommendation;
  rec.action = reply.action === 'follow_up' ? 'follow_up' : reply.action === 'close' ? 'close' : 'move_on';
  rec.nextTopicId = reply.action === 'next_topic' ? reply.topicId : null;
  if (reply.action !== 'follow_up') rec.followUpFocus = null;

  return { analysis, reply, model: res.model, latencyMs: res.latencyMs };
}
