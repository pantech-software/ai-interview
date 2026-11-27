import { Schema, Types, model, type InferSchemaType, type HydratedDocument } from 'mongoose';

/**
 * Internal per-answer analysis and the policy decision taken from it.
 * Never exposed during a live interview.
 */
const InterviewAnalysisSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    questionMessageId: { type: Types.ObjectId, required: true },
    answerMessageId: { type: Types.ObjectId, required: true },
    questionNumber: { type: Number, required: true },
    topicId: { type: String, default: null },

    understanding: { type: String, default: '' },
    candidateIntent: {
      type: String,
      enum: ['answer', 'clarification_request', 'skip_request', 'stop_request', 'other'],
      default: 'answer',
    },
    scores: {
      relevance: Number,
      completeness: Number,
      clarity: Number,
      depth: Number,
      accuracy: Number,
    },
    quality: { type: String, enum: ['strong', 'adequate', 'weak', 'off_topic', 'no_answer'] },
    keyPointsCovered: { type: [String], default: [] },
    missingInformation: { type: [String], default: [] },
    misconceptions: { type: [String], default: [] },
    contradictions: { type: [String], default: [] },
    recommendation: {
      action: String,
      followUpFocus: String,
      nextTopicId: String,
      difficultyAdjustment: String,
      rationale: String,
    },
    decision: {
      action: { type: String, enum: ['follow_up', 'next_topic', 'clarify', 'close'] },
      topicId: String,
      reason: String,
      difficultyLevel: Number,
      followUpFocus: String,
      overridden: Boolean,
    },
    /**
     * Structured turn record (spec shape): { analysis{relevance,completeness,clarity,
     * missingInformation,needsFollowUp}, decision, topic, response, isComplete }.
     * `response` is byte-identical to the interviewer message content.
     */
    turn: {
      analysis: {
        relevance: Number,
        completeness: Number,
        clarity: Number,
        missingInformation: { type: [String], default: undefined },
        needsFollowUp: Boolean,
      },
      decision: { type: String, enum: ['follow_up', 'next_topic', 'clarify', 'close'] },
      topic: { type: String, default: null },
      response: String,
      isComplete: Boolean,
    },
    replyMessageId: { type: Types.ObjectId, default: null },
    model: { type: String, default: null },
  },
  { timestamps: true, collection: 'interview_analyses' },
);
InterviewAnalysisSchema.index({ sessionId: 1, answerMessageId: 1 }, { unique: true });
InterviewAnalysisSchema.index({ sessionId: 1, questionNumber: 1 });

export type InterviewAnalysisDoc = HydratedDocument<InferSchemaType<typeof InterviewAnalysisSchema>>;
export const InterviewAnalysis = model('InterviewAnalysis', InterviewAnalysisSchema);
