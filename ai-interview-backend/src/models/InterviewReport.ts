import { Schema, Types, model, type InferSchemaType, type HydratedDocument } from 'mongoose';

const DimensionSchema = new Schema({ score: Number, comment: String, evidence: { type: [String], default: [] } }, { _id: false });

const InterviewReportSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    overallScore: { type: Number, required: true, min: 0, max: 100 },
    isPartial: { type: Boolean, default: false },
    dimensions: {
      communication: DimensionSchema,
      relevance: DimensionSchema,
      completeness: DimensionSchema,
      subjectUnderstanding: DimensionSchema,
      criticalThinking: DimensionSchema,
    },
    summary: { type: String, default: '' },
    strengths: { type: [String], default: [] },
    weaknesses: { type: [String], default: [] },
    missingInformation: { type: [String], default: [] },
    questionFeedback: {
      type: [
        new Schema(
          {
            questionMessageId: { type: Types.ObjectId },
            questionNumber: Number,
            question: String,
            answer: String,
            answerSummary: String,
            score: Number,
            feedback: String,
            idealAnswerPoints: [String],
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    recommendations: {
      type: [new Schema({ title: String, detail: String, priority: String }, { _id: false })],
      default: [],
    },
    practiceTopics: { type: [String], default: [] },
    model: { type: String, default: null },
  },
  { timestamps: true, collection: 'interview_reports' },
);
InterviewReportSchema.index({ sessionId: 1 }, { unique: true });
InterviewReportSchema.index({ userId: 1, createdAt: -1 });

export type InterviewReportDoc = HydratedDocument<InferSchemaType<typeof InterviewReportSchema>>;
export const InterviewReport = model('InterviewReport', InterviewReportSchema);

export function serializeReport(r: InterviewReportDoc) {
  const dim = (d: { score?: number | null; comment?: string | null; evidence?: string[] | null } | null | undefined) => ({
    score: d?.score ?? 0,
    comment: d?.comment ?? '',
    evidence: d?.evidence ?? [],
  });
  return {
    id: r._id.toString(),
    sessionId: r.sessionId.toString(),
    overallScore: r.overallScore,
    isPartial: r.isPartial,
    dimensions: {
      communication: dim(r.dimensions?.communication),
      relevance: dim(r.dimensions?.relevance),
      completeness: dim(r.dimensions?.completeness),
      subjectUnderstanding: dim(r.dimensions?.subjectUnderstanding),
      criticalThinking: dim(r.dimensions?.criticalThinking),
    },
    summary: r.summary,
    strengths: r.strengths,
    weaknesses: r.weaknesses,
    missingInformation: r.missingInformation,
    questionFeedback: r.questionFeedback.map((q) => ({
      questionMessageId: q.questionMessageId?.toString() ?? null,
      questionNumber: q.questionNumber ?? null,
      question: q.question ?? '',
      answer: q.answer ?? '',
      answerSummary: q.answerSummary ?? '',
      score: q.score ?? 0,
      feedback: q.feedback ?? '',
      idealAnswerPoints: q.idealAnswerPoints ?? [],
    })),
    recommendations: r.recommendations.map((x) => ({
      title: x.title ?? '',
      detail: x.detail ?? '',
      priority: x.priority ?? 'medium',
    })),
    practiceTopics: r.practiceTopics ?? [],
    model: r.model ?? null,
    createdAt: r.createdAt,
  };
}
