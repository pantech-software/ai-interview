import { z } from 'zod';

const score100 = z.coerce.number().min(0).max(100).transform((n) => Math.round(n));
const shortText = (max: number) => z.string().trim().min(1).max(max);
const textList = (maxItems: number, maxLen = 400) =>
  z.array(z.string().trim().min(1).max(maxLen)).max(maxItems).default([]);
const nullableText = (max: number) =>
  z.string().trim().max(max).nullish().transform((v) => (v ? v : null));

/** Topic coverage plan produced at interview start (job / technical / general). Server assigns ids. */
export const PlanSchema = z.object({
  topics: z
    .array(
      z.object({
        title: shortText(120),
        description: z.string().trim().max(400).default(''),
        priority: z.coerce.number().int().min(1).max(5).default(3),
        targetQuestions: z.coerce.number().int().min(1).max(5).default(1),
      }),
    )
    .min(2)
    .max(10),
});
export type PlanOutput = z.infer<typeof PlanSchema>;

/** Candidate-facing interviewer turn: what is said, and the single core question inside it. */
export const TurnSchema = z.object({
  message: shortText(1500),
  question: shortText(600),
});
export type TurnOutput = z.infer<typeof TurnSchema>;

export const ClosingSchema = z.object({
  message: shortText(1200),
});
export type ClosingOutput = z.infer<typeof ClosingSchema>;

export const CANDIDATE_INTENTS = ['answer', 'clarification_request', 'skip_request', 'stop_request', 'other'] as const;
export const ANSWER_QUALITIES = ['strong', 'adequate', 'weak', 'off_topic', 'no_answer'] as const;
export const RECOMMENDED_ACTIONS = ['follow_up', 'move_on', 'close'] as const;

/** Internal answer analysis. Never shown during the live interview. Scores are 0-100. */
export const AnalysisSchema = z.object({
  understanding: shortText(1500),
  candidateIntent: z.enum(CANDIDATE_INTENTS),
  quality: z.enum(ANSWER_QUALITIES),
  scores: z.object({
    relevance: score100,
    completeness: score100,
    clarity: score100,
    depth: score100,
    accuracy: score100,
  }),
  keyPointsCovered: textList(10),
  missingInformation: textList(10),
  misconceptions: textList(10),
  /** Statements that conflict with something the candidate said earlier in this interview. */
  contradictions: textList(5),
  recommendation: z.object({
    action: z.enum(RECOMMENDED_ACTIONS),
    followUpFocus: nullableText(400),
    nextTopicId: z.string().trim().max(40).nullish().transform((v) => v ?? null),
    difficultyAdjustment: z.enum(['increase', 'maintain', 'decrease']).default('maintain'),
    rationale: shortText(800),
  }),
});
export type AnalysisOutput = z.infer<typeof AnalysisSchema>;

export const REPLY_ACTIONS = ['follow_up', 'next_topic', 'clarify', 'close'] as const;

/**
 * Output of the single per-answer call: the internal analysis AND the candidate-facing reply.
 * `analysis` is never shown to the candidate; `reply.message` is spoken/shown verbatim.
 */
export const RespondSchema = z.object({
  analysis: AnalysisSchema,
  reply: z.object({
    action: z.enum(REPLY_ACTIONS),
    topicId: z.string().trim().max(40).nullish().transform((v) => v ?? null),
    message: shortText(1500),
    question: z.string().trim().max(600).nullish().transform((v) => (v ? v : null)),
  }),
});
export type RespondOutput = z.infer<typeof RespondSchema>;

/**
 * The structured turn record persisted for every answer (spec §7 shape). `response` is the
 * exact candidate-facing message; `analysis` is internal.
 */
export const TurnRecordSchema = z.object({
  analysis: z.object({
    relevance: z.number().min(0).max(100),
    completeness: z.number().min(0).max(100),
    clarity: z.number().min(0).max(100),
    missingInformation: z.array(z.string()),
    needsFollowUp: z.boolean(),
  }),
  decision: z.enum(['follow_up', 'next_topic', 'clarify', 'close']),
  topic: z.string().nullable(),
  response: z.string().min(1),
  isComplete: z.boolean(),
});
export type TurnRecord = z.infer<typeof TurnRecordSchema>;

const dimension = z.object({
  score: score100,
  comment: shortText(800),
  /** Short quotes or paraphrases from the candidate's answers that justify the score. */
  evidence: textList(4, 400),
});

export const EvaluationSchema = z.object({
  dimensions: z.object({
    communication: dimension,
    relevance: dimension,
    completeness: dimension,
    subjectUnderstanding: dimension,
    criticalThinking: dimension,
  }),
  summary: shortText(2000),
  strengths: textList(10),
  weaknesses: textList(10),
  missingInformation: textList(10),
  questionFeedback: z
    .array(
      z.object({
        questionNumber: z.coerce.number().int().min(1),
        answerSummary: shortText(800),
        score: score100,
        feedback: shortText(1200),
        idealAnswerPoints: textList(8),
      }),
    )
    .min(1),
  recommendations: z
    .array(
      z.object({
        title: shortText(150),
        detail: shortText(800),
        priority: z.enum(['high', 'medium', 'low']).default('medium'),
      }),
    )
    .min(1)
    .max(10),
  practiceTopics: textList(8, 200),
});
export type EvaluationOutput = z.infer<typeof EvaluationSchema>;
