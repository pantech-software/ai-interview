import { describe, expect, it } from 'vitest';
import { validateTurn } from '../src/modules/engine/generator.js';
import { findRepetition, similarity } from '../src/modules/engine/repetition.js';

describe('repetition detection', () => {
  it('flags identical and lightly rephrased questions', () => {
    const q = 'How does leader election work in a Raft cluster?';
    expect(similarity(q, q)).toBe(1);
    expect(similarity(q, 'how does LEADER election work in a raft cluster')).toBe(1);
    expect(findRepetition('Can you explain how leader election works in a Raft cluster?', [q])).not.toBeNull();
  });

  it('does not flag genuinely different questions on the same subject', () => {
    const prev = ['How does leader election work in a Raft cluster?'];
    expect(findRepetition('What happens to quorum writes during a network partition?', prev)).toBeNull();
    expect(findRepetition('Why might log compaction be needed in Raft?', prev)).toBeNull();
  });

  it('handles scripts without spaces', () => {
    expect(similarity('分布式系统中的一致性是什么意思', '分布式系统中的一致性是什么意思')).toBe(1);
    expect(similarity('分布式系统中的一致性是什么意思', '你最喜欢的编程语言是哪一种为什么')).toBeLessThan(0.3);
  });
});

describe('turn validation', () => {
  const prev = ['How does leader election work in a Raft cluster?'];

  it('accepts a well-formed single question', () => {
    expect(validateTurn({ message: 'Thanks. What limits Kafka partition throughput?', question: 'What limits Kafka partition throughput?' }, prev)).toBeNull();
  });

  it('rejects a question that is not inside the spoken message', () => {
    expect(validateTurn({ message: 'Thanks. Tell me about Kafka.', question: 'What limits Kafka partition throughput?' }, prev)).toMatch(/verbatim/);
  });

  it('rejects multiple questions', () => {
    expect(
      validateTurn({ message: 'What is X? And why Y?', question: 'What is X? And why Y?' }, prev),
    ).toMatch(/exactly one question/);
  });

  it('rejects a repeated question', () => {
    expect(validateTurn({ message: `Okay. ${prev[0]}`, question: prev[0]! }, prev)).toMatch(/repeats/);
  });

  it('allows re-asking the current question only for clarification', () => {
    expect(validateTurn({ message: `Sure. ${prev[0]}`, question: prev[0]! }, prev, { allowSimilarTo: prev[0] })).toBeNull();
  });
});
