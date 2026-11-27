import { Schema, Types, model, type InferSchemaType, type HydratedDocument } from 'mongoose';

export const MESSAGE_ROLES = ['interviewer', 'candidate'] as const;
export const MESSAGE_KINDS = ['question', 'follow_up', 'closing', 'answer'] as const;

const InterviewMessageSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    seq: { type: Number, required: true },
    role: { type: String, enum: MESSAGE_ROLES, required: true },
    kind: { type: String, enum: MESSAGE_KINDS, required: true },
    /** Exact, authoritative text shown/spoken to the user. */
    content: { type: String, required: true },
    /** For interviewer questions: the core question alone (used for repetition checks / reports). */
    question: { type: String, default: null },
    questionNumber: { type: Number, default: null },
    topicId: { type: String, default: null },
    /** For candidate answers: the interviewer message being answered. */
    replyToMessageId: { type: Types.ObjectId, default: null },
    /** For candidate answers: whether the interviewer has replied yet. */
    replyState: { type: String, enum: ['awaiting_reply', 'replied', null], default: null },
    /** For candidate answers: the interviewer message that replied (set in the same transaction). */
    replyMessageId: { type: Types.ObjectId, default: null },
    inputMode: { type: String, enum: ['text', 'voice', null], default: null },
    idempotencyKey: { type: String, default: null },
    requestHash: { type: String, default: null },
    model: { type: String, default: null },
  },
  { timestamps: true, collection: 'interview_messages' },
);

InterviewMessageSchema.index({ sessionId: 1, seq: 1 }, { unique: true });
InterviewMessageSchema.index(
  { sessionId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
// At most one candidate answer per interviewer question.
InterviewMessageSchema.index(
  { replyToMessageId: 1 },
  { unique: true, partialFilterExpression: { replyToMessageId: { $type: 'objectId' } } },
);

export type InterviewMessageDoc = HydratedDocument<InferSchemaType<typeof InterviewMessageSchema>>;
export const InterviewMessage = model('InterviewMessage', InterviewMessageSchema);

export function serializeMessage(m: InterviewMessageDoc) {
  return {
    id: m._id.toString(),
    sessionId: m.sessionId.toString(),
    seq: m.seq,
    role: m.role,
    kind: m.kind,
    content: m.content,
    questionNumber: m.questionNumber ?? null,
    topicId: m.topicId ?? null,
    inputMode: m.inputMode ?? null,
    createdAt: m.createdAt,
  };
}
export type MessageDTO = ReturnType<typeof serializeMessage>;
