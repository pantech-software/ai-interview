import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';

const RefreshSessionSchema = new Schema(
  {
    family: { type: String, required: true },
    jti: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, default: () => new Date() },
    userAgent: { type: String },
  },
  { _id: false },
);

const PreferencesSchema = new Schema(
  {
    language: { type: String, default: 'en' },
    inputMode: { type: String, enum: ['text', 'voice'], default: 'voice' },
    autoPlayVoice: { type: Boolean, default: true },
    voiceId: { type: String, default: null },
  },
  { _id: false },
);

/**
 * candidate: takes interviews (every self-registered and guest account).
 * reviewer: HR: may review proctoring recordings and alerts of all candidates.
 * admin: reviewer + manages roles and may delete recordings.
 * Roles are granted only by an admin (or the `user:role` CLI), never by self-registration.
 */
export const USER_ROLES = ['candidate', 'reviewer', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

const UserSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, lowercase: true, trim: true, default: undefined },
    passwordHash: { type: String, default: null, select: false },
    isGuest: { type: Boolean, default: false },
    role: { type: String, enum: USER_ROLES, default: 'candidate' },
    preferences: { type: PreferencesSchema, default: () => ({}) },
    refreshSessions: { type: [RefreshSessionSchema], default: [], select: false },
    /** Optional generated interviewer avatar (OPENROUTER_IMAGE_MODEL). Loaded only on demand. */
    avatarImage: {
      type: new Schema({ data: Buffer, contentType: String, createdAt: Date }, { _id: false }),
      default: undefined,
      select: false,
    },
    avatarUpdatedAt: { type: Date, default: null },
    lastLoginAt: { type: Date },
  },
  { timestamps: true, collection: 'users' },
);

UserSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });

export type UserDoc = HydratedDocument<InferSchemaType<typeof UserSchema>>;
export const User = model('User', UserSchema);

export function serializeUser(u: UserDoc) {
  return {
    id: u._id.toString(),
    name: u.name,
    email: u.email ?? null,
    isGuest: u.isGuest,
    role: (u.role ?? 'candidate') as UserRole,
    hasAvatar: !!u.avatarUpdatedAt,
    preferences: {
      language: u.preferences?.language ?? 'en',
      inputMode: u.preferences?.inputMode ?? 'voice',
      autoPlayVoice: u.preferences?.autoPlayVoice ?? true,
      voiceId: u.preferences?.voiceId ?? null,
    },
    createdAt: u.createdAt,
  };
}
