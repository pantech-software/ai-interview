import { Schema, Types, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { ConfigFields, configSnapshot } from './InterviewConfig.js';

export const SESSION_STATUSES = ['created', 'in_progress', 'completed', 'ended_early', 'abandoned'] as const;
export const EVALUATION_STATUSES = ['none', 'pending', 'running', 'completed', 'failed', 'skipped'] as const;
export const TOPIC_STATUSES = ['pending', 'in_progress', 'covered', 'skipped'] as const;

export type SessionStatus = (typeof SESSION_STATUSES)[number];
export type EvaluationStatus = (typeof EVALUATION_STATUSES)[number];
export type TopicStatus = (typeof TOPIC_STATUSES)[number];

const TopicSchema = new Schema(
  {
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    priority: { type: Number, default: 3 },
    targetQuestions: { type: Number, default: 1 },
    status: { type: String, enum: TOPIC_STATUSES, default: 'pending' },
    questionsAsked: { type: Number, default: 0 },
    followUpsAsked: { type: Number, default: 0 },
  },
  { _id: false },
);

const LockSchema = new Schema(
  {
    token: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    stage: { type: String, default: 'processing' },
  },
  { _id: false },
);

const InterviewSessionSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    configId: { type: Types.ObjectId, ref: 'InterviewConfig', default: null },
    config: { type: new Schema(ConfigFields, { _id: false }), required: true },

    status: { type: String, enum: SESSION_STATUSES, default: 'created' },
    evaluationStatus: { type: String, enum: EVALUATION_STATUSES, default: 'none' },
    endReason: { type: String, default: null },

    questionCount: { type: Number, default: 0, min: 0 },
    maxQuestions: { type: Number, required: true },
    durationMinutes: { type: Number, required: true },
    startedAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },

    pendingQuestionMessageId: { type: Types.ObjectId, default: null },
    messageSeq: { type: Number, default: 0 },

    plan: { type: [TopicSchema], default: [] },
    currentTopicId: { type: String, default: null },
    baseDifficultyLevel: { type: Number, default: 2 },
    difficultyLevel: { type: Number, default: 2 },
    consecutiveNonAnswers: { type: Number, default: 0 },

    lock: { type: LockSchema, default: null },
    startIdempotencyKey: { type: String, default: null },
    /** Idempotency-Key of the POST /sessions request that created it (duplicate requests return this session). */
    createIdempotencyKey: { type: String, default: null },
    overallScore: { type: Number, default: null },
  },
  { timestamps: true, collection: 'interview_sessions' },
);
InterviewSessionSchema.index({ userId: 1, createdAt: -1 });
InterviewSessionSchema.index({ status: 1 });
InterviewSessionSchema.index(
  { userId: 1, createIdempotencyKey: 1 },
  { unique: true, partialFilterExpression: { createIdempotencyKey: { $type: 'string' } } },
);

export type InterviewSessionDoc = HydratedDocument<InferSchemaType<typeof InterviewSessionSchema>>;
export const InterviewSession = model('InterviewSession', InterviewSessionSchema);

export function serializeSession(s: InterviewSessionDoc) {
  return {
    id: s._id.toString(),
    status: s.status,
    evaluationStatus: s.evaluationStatus,
    endReason: s.endReason ?? null,
    config: configSnapshot(s.config),
    questionCount: s.questionCount,
    maxQuestions: s.maxQuestions,
    durationMinutes: s.durationMinutes,
    currentTopicId: s.currentTopicId ?? null,
    /** Number of messages in the session's history (interview_messages, joined by sessionId). */
    messageCount: s.messageSeq ?? 0,
    startedAt: s.startedAt,
    endsAt: s.endsAt,
    completedAt: s.completedAt,
    pendingQuestionMessageId: s.pendingQuestionMessageId?.toString() ?? null,
    processing: !!(s.lock && s.lock.expiresAt > new Date()),
    coverage: s.plan.map((t) => ({ id: t.id, title: t.title, status: t.status })),
    overallScore: s.overallScore ?? null,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
export type SessionDTO = ReturnType<typeof serializeSession>;
