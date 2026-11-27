import { Schema, Types, model } from 'mongoose';

const UsageLogSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: 'User', default: null },
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', default: null },
    kind: { type: String, enum: ['llm', 'tts', 'stt', 'image'], required: true },
    provider: { type: String, required: true },
    model: { type: String, default: null },
    operation: { type: String, required: true },
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    characters: { type: Number, default: 0 },
    latencyMs: { type: Number, default: 0 },
    attempts: { type: Number, default: 1 },
    success: { type: Boolean, required: true },
    errorCode: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'usage_logs' },
);
UsageLogSchema.index({ userId: 1, createdAt: -1 });
UsageLogSchema.index({ sessionId: 1 });

export const UsageLog = model('UsageLog', UsageLogSchema);
