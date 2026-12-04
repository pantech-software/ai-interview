import { Schema, Types, model, type InferSchemaType, type HydratedDocument } from 'mongoose';

export const INTERVIEW_TYPES = ['university_admission', 'job', 'technical', 'visa', 'general'] as const;
export const DIFFICULTIES = ['beginner', 'intermediate', 'advanced'] as const;

export type InterviewType = (typeof INTERVIEW_TYPES)[number];
export type Difficulty = (typeof DIFFICULTIES)[number];

/** Shared shape used both for saved configs and the immutable snapshot stored on sessions. */
export const ConfigFields = {
  title: { type: String, trim: true, maxlength: 120 },
  interviewType: { type: String, enum: INTERVIEW_TYPES, required: true },
  subject: { type: String, required: true, trim: true, maxlength: 200 },
  /** Target university or company (optional). */
  targetOrganization: { type: String, trim: true, maxlength: 200, default: '' },
  /** Course or job role (optional). */
  role: { type: String, trim: true, maxlength: 200, default: '' },
  difficulty: { type: String, enum: DIFFICULTIES, required: true },
  language: { type: String, enum: ['en', 'bn', 'hi'], required: true, default: 'en' },
  mode: { type: String, enum: ['voice', 'text'], required: true, default: 'text' },
  durationMinutes: { type: Number, required: true, min: 10, max: 30, validate: { validator: (v: number) => [10, 15, 30].includes(v), message: 'durationMinutes must be 10, 15 or 30' } },
  maxQuestions: { type: Number, required: true, min: 3, max: 20 },
  background: { type: String, trim: true, maxlength: 4000, default: '' },
  /** Webcam monitoring + recording (requires the candidate's consent before the interview starts). */
  proctored: { type: Boolean, default: false },
} as const;

const InterviewConfigSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: 'User', required: true, index: true },
    ...ConfigFields,
  },
  { timestamps: true, collection: 'interview_configs' },
);
InterviewConfigSchema.index({ userId: 1, createdAt: -1 });

export type InterviewConfigDoc = HydratedDocument<InferSchemaType<typeof InterviewConfigSchema>>;
export const InterviewConfig = model('InterviewConfig', InterviewConfigSchema);

type ConfigLike = {
  title?: string | null;
  interviewType: InterviewType;
  subject: string;
  targetOrganization?: string | null;
  role?: string | null;
  difficulty: Difficulty;
  language: string;
  mode?: string | null;
  durationMinutes: number;
  maxQuestions: number;
  background?: string | null;
  proctored?: boolean | null;
};

/** Plain config snapshot (used for API responses and session snapshots). */
export function configSnapshot(c: ConfigLike) {
  return {
    title: c.title ?? null,
    interviewType: c.interviewType,
    subject: c.subject,
    targetOrganization: c.targetOrganization ?? '',
    role: c.role ?? '',
    difficulty: c.difficulty,
    language: c.language as 'en' | 'bn' | 'hi',
    mode: (c.mode ?? 'text') as 'voice' | 'text',
    durationMinutes: c.durationMinutes,
    maxQuestions: c.maxQuestions,
    background: c.background ?? '',
    proctored: !!c.proctored,
  };
}

export function serializeConfig(c: InterviewConfigDoc) {
  return { id: c._id.toString(), ...configSnapshot(c), createdAt: c.createdAt };
}
