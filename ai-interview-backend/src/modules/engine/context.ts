import type { InterviewMessageDoc } from '../../models/InterviewMessage.js';
import type { InterviewSessionDoc } from '../../models/InterviewSession.js';
import { languageLabel } from './catalog.js';
import type { InterviewCtx, QAPair, TopicCtx } from './prompts.js';

export function interviewCtx(session: InterviewSessionDoc): InterviewCtx {
  const c = session.config;
  return {
    type: c.interviewType,
    subject: c.subject,
    targetOrganization: c.targetOrganization ?? '',
    role: c.role ?? '',
    difficulty: c.difficulty,
    language: c.language,
    languageName: languageLabel(c.language),
    mode: (c.mode ?? 'text') as 'voice' | 'text',
    durationMinutes: c.durationMinutes,
    maxQuestions: session.maxQuestions,
    background: c.background ?? '',
  };
}

export function topicCtx(session: InterviewSessionDoc): TopicCtx[] {
  return session.plan.map((t) => ({
    id: t.id,
    title: t.title,
    description: t.description ?? '',
    status: t.status,
    questionsAsked: t.questionsAsked,
    followUpsAsked: t.followUpsAsked,
  }));
}

/**
 * Pairs each interviewer question with the candidate answer that replied to it,
 * in conversation order. Clarification re-asks share a question number.
 */
export function buildQAPairs(messages: InterviewMessageDoc[]): QAPair[] {
  const answersByQuestion = new Map<string, InterviewMessageDoc>();
  for (const m of messages) {
    if (m.role === 'candidate' && m.replyToMessageId) answersByQuestion.set(m.replyToMessageId.toString(), m);
  }
  return messages
    .filter((m) => m.role === 'interviewer' && (m.kind === 'question' || m.kind === 'follow_up'))
    .sort((a, b) => a.seq - b.seq)
    .map((q) => ({
      questionNumber: q.questionNumber ?? 0,
      kind: q.kind as 'question' | 'follow_up',
      topicId: q.topicId ?? null,
      question: q.question ?? q.content,
      answer: answersByQuestion.get(q._id.toString())?.content ?? null,
    }));
}

/** Every question asked so far (core question text), used for repetition prevention. */
export function previousQuestions(messages: InterviewMessageDoc[]): string[] {
  return messages
    .filter((m) => m.role === 'interviewer' && (m.kind === 'question' || m.kind === 'follow_up'))
    .sort((a, b) => a.seq - b.seq)
    .map((m) => m.question ?? m.content);
}

export function minutesRemaining(session: InterviewSessionDoc, now = new Date()) {
  if (!session.endsAt) return session.durationMinutes;
  return Math.max(0, Math.round(((session.endsAt.getTime() - now.getTime()) / 60000) * 10) / 10);
}
