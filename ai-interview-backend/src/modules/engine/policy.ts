/**
 * Deterministic adaptive interview policy.
 *
 * The LLM analysis *recommends* an action. This module *decides*, enforcing hard constraints
 * (question limit, duration, follow-up caps, topic coverage, clarification limits) so that the
 * interview flow is predictable and testable regardless of model behaviour.
 */
import { clamp } from '../../lib/util.js';
import { MAX_DIFFICULTY_LEVEL, MIN_DIFFICULTY_LEVEL } from './catalog.js';
import type { AnalysisOutput } from './schemas.js';

export type DecisionAction = 'follow_up' | 'next_topic' | 'clarify' | 'close';
export type CloseReason =
  | 'question_limit'
  | 'time_limit'
  | 'coverage_complete'
  | 'candidate_requested_end';

export interface PolicyTopic {
  id: string;
  title: string;
  priority: number;
  status: 'pending' | 'in_progress' | 'covered' | 'skipped';
  questionsAsked: number;
  followUpsAsked: number;
}

export interface PolicyState {
  questionCount: number;
  maxQuestions: number;
  now: Date;
  endsAt: Date;
  plan: PolicyTopic[];
  currentTopicId: string | null;
  difficultyLevel: number;
  baseDifficultyLevel: number;
  consecutiveNonAnswers: number;
  /** Clarifications already given for the question currently being answered. */
  clarificationsOnCurrentQuestion: number;
  maxFollowUpsPerTopic: number;
}

export interface Decision {
  action: DecisionAction;
  /** Topic for the next question (null when closing). */
  topicId: string | null;
  reason: string;
  closeReason?: CloseReason;
  followUpFocus: string | null;
  difficultyLevel: number;
  /** True when the policy overrode the LLM's recommendation. */
  overridden: boolean;
  /** Updated consecutive non-answer counter to persist. */
  consecutiveNonAnswers: number;
}

/** Below this many seconds left, the interview closes rather than asking another question. */
export const MIN_SECONDS_FOR_NEW_QUESTION = 45;
export const MAX_CLARIFICATIONS_PER_QUESTION = 1;

export function nextDifficulty(state: Pick<PolicyState, 'difficultyLevel' | 'baseDifficultyLevel'>, adj: string) {
  const delta = adj === 'increase' ? 1 : adj === 'decrease' ? -1 : 0;
  const min = Math.max(MIN_DIFFICULTY_LEVEL, state.baseDifficultyLevel - 1);
  const max = Math.min(MAX_DIFFICULTY_LEVEL, state.baseDifficultyLevel + 1);
  return clamp(state.difficultyLevel + delta, min, max);
}

export function pickNextTopic(plan: PolicyTopic[], suggestedId: string | null, currentTopicId: string | null) {
  const pending = plan.filter((t) => t.status === 'pending' && t.id !== currentTopicId);
  if (pending.length === 0) return null;
  const suggested = suggestedId ? pending.find((t) => t.id === suggestedId) : undefined;
  if (suggested) return { topic: suggested, usedSuggestion: true };
  // Highest priority (1 = must cover) first; ties keep plan order.
  const sorted = [...pending].sort((a, b) => a.priority - b.priority || plan.indexOf(a) - plan.indexOf(b));
  return { topic: sorted[0]!, usedSuggestion: false };
}

/**
 * Which interviewer actions are possible BEFORE the answer is analysed, using the same hard
 * limits as `decide`. The single per-answer LLM call is told to choose only from these, so its
 * reply almost always matches the policy decision and no second call is needed.
 * `decide` remains the authority; this is advisory input for the model.
 */
export function allowedReplyActions(state: Omit<PolicyState, 'difficultyLevel' | 'baseDifficultyLevel'>): DecisionAction[] {
  const secondsLeft = (state.endsAt.getTime() - state.now.getTime()) / 1000;
  const allowed: DecisionAction[] = [];
  if (state.clarificationsOnCurrentQuestion < MAX_CLARIFICATIONS_PER_QUESTION && secondsLeft > 0 && state.currentTopicId) {
    allowed.push('clarify');
  }
  const limitReached = state.questionCount >= state.maxQuestions || secondsLeft < MIN_SECONDS_FOR_NEW_QUESTION;
  if (!limitReached) {
    const current = state.plan.find((t) => t.id === state.currentTopicId);
    if (current && current.followUpsAsked < state.maxFollowUpsPerTopic && state.consecutiveNonAnswers < 2) {
      allowed.push('follow_up');
    }
    if (state.plan.some((t) => t.status === 'pending' && t.id !== state.currentTopicId)) allowed.push('next_topic');
  }
  allowed.push('close');
  return allowed;
}

/**
 * The current question should be asked again (without consuming a question) when the candidate
 * asked for clarification, or gave no real answer: an empty reply, a greeting such as
 * "hello hi", filler, or an unintelligible speech-recognition fragment.
 */
export function shouldReask(analysis: Pick<AnalysisOutput, 'candidateIntent' | 'quality'>): boolean {
  if (analysis.candidateIntent === 'clarification_request') return true;
  return analysis.quality === 'no_answer' && (analysis.candidateIntent === 'answer' || analysis.candidateIntent === 'other');
}

export function decide(state: PolicyState, analysis: AnalysisOutput): Decision {
  const rec = analysis.recommendation;
  const difficultyLevel = nextDifficulty(state, rec.difficultyAdjustment);
  const isNonAnswer = analysis.quality === 'no_answer' || analysis.candidateIntent === 'skip_request';
  const consecutiveNonAnswers = isNonAnswer ? state.consecutiveNonAnswers + 1 : 0;
  const base = { difficultyLevel, consecutiveNonAnswers, followUpFocus: null as string | null };
  const close = (closeReason: CloseReason, reason: string, overridden: boolean): Decision => ({
    ...base,
    action: 'close',
    topicId: null,
    closeReason,
    reason,
    overridden,
  });

  // 1. Candidate explicitly asked to stop.
  if (analysis.candidateIntent === 'stop_request') {
    return close('candidate_requested_end', 'Candidate asked to end the interview', rec.action !== 'close');
  }

  // 2. Clarification / re-ask does not consume a question, but is capped per question.
  const secondsLeft = (state.endsAt.getTime() - state.now.getTime()) / 1000;
  if (
    shouldReask(analysis) &&
    state.clarificationsOnCurrentQuestion < MAX_CLARIFICATIONS_PER_QUESTION &&
    secondsLeft > 0 &&
    state.currentTopicId
  ) {
    const asked = analysis.candidateIntent === 'clarification_request';
    return {
      ...base,
      difficultyLevel: state.difficultyLevel,
      // A non-answer still counts towards "repeated non-answers"; an explicit clarification request does not.
      consecutiveNonAnswers: asked ? state.consecutiveNonAnswers : consecutiveNonAnswers,
      action: 'clarify',
      topicId: state.currentTopicId,
      reason: asked
        ? 'Candidate asked for clarification of the current question'
        : 'No real answer (greeting, filler or unclear speech): politely re-asking the same question',
      overridden: false,
    };
  }

  // 3. Hard limits.
  if (state.questionCount >= state.maxQuestions) {
    return close('question_limit', `Question limit of ${state.maxQuestions} reached`, rec.action !== 'close');
  }
  if (secondsLeft < MIN_SECONDS_FOR_NEW_QUESTION) {
    return close('time_limit', 'Interview duration reached', rec.action !== 'close');
  }

  const current = state.plan.find((t) => t.id === state.currentTopicId) ?? null;

  // 4. Follow-up, if recommended and allowed.
  const followUpAllowed =
    !!current &&
    current.followUpsAsked < state.maxFollowUpsPerTopic &&
    consecutiveNonAnswers < 2 &&
    analysis.candidateIntent !== 'skip_request';
  if (rec.action === 'follow_up' && followUpAllowed) {
    return {
      ...base,
      action: 'follow_up',
      topicId: current!.id,
      followUpFocus: rec.followUpFocus ?? analysis.missingInformation[0] ?? null,
      reason: rec.rationale,
      overridden: false,
    };
  }

  // 5. Move to the next topic.
  const next = pickNextTopic(state.plan, rec.nextTopicId, state.currentTopicId);
  if (next) {
    const overridden = rec.action !== 'move_on' || (!!rec.nextTopicId && !next.usedSuggestion);
    const why =
      rec.action === 'follow_up'
        ? consecutiveNonAnswers >= 2
          ? 'Repeated non-answers: moving to the next topic'
          : `Follow-up limit (${state.maxFollowUpsPerTopic}) reached for this topic`
        : rec.action === 'close'
          ? 'Topics remain and the candidate did not ask to stop: continuing'
          : rec.rationale;
    return { ...base, action: 'next_topic', topicId: next.topic.id, reason: why, overridden };
  }

  // 6. Every topic covered.
  return close('coverage_complete', 'All planned topics have been covered', rec.action !== 'close' && rec.action !== 'move_on');
}
