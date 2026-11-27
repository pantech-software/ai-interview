import { Schema, model } from 'mongoose';

/**
 * Daily interview-creation counters. One document per (subject, calendar day).
 * Subjects: `user:<userId>` (guest or registered account) and `guestnet:<hmac(network)>`
 * (all guest accounts from one network). Counters are separate from interview_sessions, so
 * deleting or abandoning interviews never gives slots back, and history is never touched.
 */
const InterviewQuotaSchema = new Schema(
  {
    subject: { type: String, required: true },
    /** YYYY-MM-DD in INTERVIEW_LIMIT_TIMEZONE. */
    day: { type: String, required: true },
    count: { type: Number, required: true, min: 0, default: 0 },
    /** Old counters are removed by the TTL index a few days after their day ends. */
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'interview_quotas' },
);
InterviewQuotaSchema.index({ subject: 1, day: 1 }, { unique: true });
InterviewQuotaSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const InterviewQuota = model('InterviewQuota', InterviewQuotaSchema);
