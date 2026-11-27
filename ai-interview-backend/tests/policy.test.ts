import { describe, expect, it } from 'vitest';
import { decide, nextDifficulty, pickNextTopic, type PolicyState, type PolicyTopic } from '../src/modules/engine/policy.js';
import { AnalysisSchema } from '../src/modules/engine/schemas.js';
import { analysisJson, type Analysis } from './helpers.js';

const topics = (): PolicyTopic[] => [
  { id: 't1', title: 'A', priority: 1, status: 'in_progress', questionsAsked: 1, followUpsAsked: 0 },
  { id: 't2', title: 'B', priority: 3, status: 'pending', questionsAsked: 0, followUpsAsked: 0 },
  { id: 't3', title: 'C', priority: 1, status: 'pending', questionsAsked: 0, followUpsAsked: 0 },
];

const state = (over: Partial<PolicyState> = {}): PolicyState => ({
  questionCount: 2,
  maxQuestions: 8,
  now: new Date('2026-01-01T10:00:00Z'),
  endsAt: new Date('2026-01-01T10:15:00Z'),
  plan: topics(),
  currentTopicId: 't1',
  difficultyLevel: 2,
  baseDifficultyLevel: 2,
  consecutiveNonAnswers: 0,
  clarificationsOnCurrentQuestion: 0,
  maxFollowUpsPerTopic: 2,
  ...over,
});
const analysis = (a: Analysis) => AnalysisSchema.parse(analysisJson(a));

describe('interview policy', () => {
  it('follows up when recommended and under the per-topic cap', () => {
    const d = decide(state(), analysis({ action: 'follow_up', followUpFocus: 'their caching claim' }));
    expect(d.action).toBe('follow_up');
    expect(d.topicId).toBe('t1');
    expect(d.followUpFocus).toBe('their caching claim');
    expect(d.overridden).toBe(false);
  });

  it('forces a topic change when the follow-up cap is reached', () => {
    const plan = topics();
    plan[0]!.followUpsAsked = 2;
    const d = decide(state({ plan }), analysis({ action: 'follow_up' }));
    expect(d.action).toBe('next_topic');
    expect(d.overridden).toBe(true);
  });

  it('closes when the question limit is reached, even if the LLM wants a follow-up', () => {
    const d = decide(state({ questionCount: 8, maxQuestions: 8 }), analysis({ action: 'follow_up' }));
    expect(d.action).toBe('close');
    expect(d.closeReason).toBe('question_limit');
  });

  it('closes when the time is up', () => {
    const d = decide(state({ now: new Date('2026-01-01T10:14:30Z') }), analysis({ action: 'move_on' }));
    expect(d.action).toBe('close');
    expect(d.closeReason).toBe('time_limit');
  });

  it('closes when the candidate asks to stop', () => {
    const d = decide(state(), analysis({ candidateIntent: 'stop_request', action: 'close' }));
    expect(d).toMatchObject({ action: 'close', closeReason: 'candidate_requested_end' });
  });

  it('prefers the LLM-suggested pending topic, else highest priority in plan order', () => {
    expect(decide(state(), analysis({ action: 'move_on', nextTopicId: 't2' })).topicId).toBe('t2');
    // t3 has priority 1 and beats t2 (priority 3)
    expect(decide(state(), analysis({ action: 'move_on' })).topicId).toBe('t3');
    // invalid suggestion falls back
    expect(decide(state(), analysis({ action: 'move_on', nextTopicId: 't1' })).topicId).toBe('t3');
  });

  it('closes with coverage_complete when no pending topics remain', () => {
    const plan = topics().map((t) => ({ ...t, status: t.id === 't1' ? 'in_progress' : 'covered' }) as PolicyTopic);
    const d = decide(state({ plan }), analysis({ action: 'move_on' }));
    expect(d).toMatchObject({ action: 'close', closeReason: 'coverage_complete' });
  });

  it('allows one clarification per question without consuming a question', () => {
    const d = decide(state(), analysis({ candidateIntent: 'clarification_request', quality: 'no_answer' }));
    expect(d.action).toBe('clarify');
    expect(d.topicId).toBe('t1');
    const d2 = decide(
      state({ clarificationsOnCurrentQuestion: 1 }),
      analysis({ candidateIntent: 'clarification_request', quality: 'no_answer', action: 'move_on' }),
    );
    expect(d2.action).toBe('next_topic');
  });

  it('moves on after two consecutive non-answers instead of following up', () => {
    // The question was already re-asked once, so the re-ask cap is used up.
    const d = decide(
      state({ consecutiveNonAnswers: 1, clarificationsOnCurrentQuestion: 1 }),
      analysis({ quality: 'no_answer', action: 'follow_up' }),
    );
    expect(d.action).toBe('next_topic');
    expect(d.consecutiveNonAnswers).toBe(2);
  });

  it('re-asks the same question once after a non-answer such as a greeting, without consuming a question', () => {
    const d = decide(state(), analysis({ quality: 'no_answer', candidateIntent: 'other', action: 'follow_up' }));
    expect(d.action).toBe('clarify');
    expect(d.topicId).toBe(state().currentTopicId);
    expect(d.consecutiveNonAnswers).toBe(1);
    expect(d.reason).toMatch(/re-asking/);
    // An explicit clarification request is not counted as a non-answer.
    expect(decide(state(), analysis({ candidateIntent: 'clarification_request' })).consecutiveNonAnswers).toBe(0);
  });

  it('a skip request never produces a follow-up', () => {
    const d = decide(state(), analysis({ candidateIntent: 'skip_request', quality: 'no_answer', action: 'follow_up' }));
    expect(d.action).toBe('next_topic');
  });

  it('adapts difficulty within base ±1', () => {
    expect(nextDifficulty({ difficultyLevel: 2, baseDifficultyLevel: 2 }, 'increase')).toBe(3);
    expect(nextDifficulty({ difficultyLevel: 3, baseDifficultyLevel: 2 }, 'increase')).toBe(3);
    expect(nextDifficulty({ difficultyLevel: 1, baseDifficultyLevel: 2 }, 'decrease')).toBe(1);
    expect(nextDifficulty({ difficultyLevel: 1, baseDifficultyLevel: 1 }, 'decrease')).toBe(1);
  });

  it('pickNextTopic never returns the current topic', () => {
    const plan = topics();
    plan[0]!.status = 'pending';
    expect(pickNextTopic(plan, 't1', 't1')?.topic.id).not.toBe('t1');
  });
});
