import { generateStructured } from '../ai/llmClient.js';
import { INTERVIEW_TYPE_INFO } from './catalog.js';
import { normaliseText } from './repetition.js';
import { planPrompt, type InterviewCtx } from './prompts.js';
import { PlanSchema } from './schemas.js';

export interface PlannedTopic {
  id: string;
  title: string;
  description: string;
  priority: number;
  targetQuestions: number;
}

/** Number of planned topics for a question budget (follow-ups average ~0.6 per topic). */
export function topicCountFor(maxQuestions: number) {
  return Math.max(2, Math.min(10, Math.round(maxQuestions / 1.6)));
}

export async function planInterview(
  interview: InterviewCtx,
  opts: { model?: string; userId: string; sessionId: string; deadline?: number },
): Promise<{ topics: PlannedTopic[]; model: string | null }> {
  // University admission and visa interviews have a required topic set; the AI chooses the
  // order adaptively during the interview (via nextTopicId), so no planning call is needed.
  const fixed = INTERVIEW_TYPE_INFO[interview.type].fixedTopics;
  if (fixed) {
    return {
      topics: fixed.map((t) => ({ id: t.id, title: t.title, description: t.description, priority: t.priority, targetQuestions: 1 })),
      model: null,
    };
  }
  const topicCount = topicCountFor(interview.maxQuestions);
  const { system, user } = planPrompt(interview, topicCount);
  const res = await generateStructured({
    operation: 'plan',
    schema: PlanSchema,
    system,
    user,
    model: opts.model,
    temperature: 0.5,
    deadline: opts.deadline,
    context: { userId: opts.userId, sessionId: opts.sessionId },
    validate: (plan) => {
      if (plan.topics.length < Math.min(2, topicCount)) return `Expected ${topicCount} topics`;
      const titles = plan.topics.map((t) => normaliseText(t.title));
      if (new Set(titles).size !== titles.length) return 'Topic titles must be distinct';
      return null;
    },
  });
  // Server-assigned stable ids; never trust model-provided identifiers.
  const topics = res.data.topics.slice(0, 10).map((t, idx) => ({
    id: `t${idx + 1}`,
    title: t.title,
    description: t.description,
    priority: t.priority,
    targetQuestions: t.targetQuestions,
  }));
  return { topics, model: res.model };
}
