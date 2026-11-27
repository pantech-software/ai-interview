import bcrypt from 'bcryptjs';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { User, type UserDoc } from '../../models/User.js';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from './tokens.js';

const MAX_REFRESH_SESSIONS = 10;
const BCRYPT_ROUNDS = env.NODE_ENV === 'test' ? 4 : 12;
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', BCRYPT_ROUNDS);

export interface AuthResult {
  user: UserDoc;
  accessToken: string;
  refreshToken: string;
}

async function issueTokens(user: UserDoc, userAgent?: string, family?: string): Promise<AuthResult> {
  const refresh = signRefreshToken(user._id.toString(), family);
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_SECONDS * 1000);
  // Drop expired sessions, append the new one, keep only the most recent N.
  await User.updateOne({ _id: user._id }, { $pull: { refreshSessions: { expiresAt: { $lte: new Date() } } } });
  await User.updateOne(
    { _id: user._id },
    {
      $push: {
        refreshSessions: {
          $each: [{ family: refresh.family, jti: refresh.jti, expiresAt, userAgent }],
          $slice: -MAX_REFRESH_SESSIONS,
        },
      },
    },
  );
  return {
    user,
    accessToken: signAccessToken({ userId: user._id.toString(), isGuest: user.isGuest }),
    refreshToken: refresh.token,
  };
}

export async function register(
  input: { name: string; email: string; password: string },
  opts: { guestUserId?: string; userAgent?: string },
): Promise<AuthResult> {
  const email = input.email.toLowerCase().trim();
  if (await User.exists({ email })) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  // Guest upgrade: keep the same user id so interview history carries over.
  if (opts.guestUserId) {
    const upgraded = await User.findOneAndUpdate(
      { _id: opts.guestUserId, isGuest: true },
      { $set: { name: input.name, email, passwordHash, isGuest: false, refreshSessions: [] } },
      { returnDocument: 'after' },
    );
    if (upgraded) {
      logger.info({ userId: upgraded._id.toString() }, 'guest upgraded to account');
      return issueTokens(upgraded, opts.userAgent);
    }
  }

  try {
    const user = await User.create({ name: input.name, email, passwordHash, isGuest: false });
    return issueTokens(user, opts.userAgent);
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function login(input: { email: string; password: string }, userAgent?: string): Promise<AuthResult> {
  const user = await User.findOne({ email: input.email.toLowerCase().trim() }).select('+passwordHash');
  // Compare against a dummy hash when the user is missing to keep timing uniform.
  const hash = user?.passwordHash ?? DUMMY_HASH;
  const ok = await bcrypt.compare(input.password, hash);
  if (!user || !ok || !user.passwordHash) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }
  user.lastLoginAt = new Date();
  await user.save();
  return issueTokens(user, userAgent);
}

export async function createGuest(userAgent?: string): Promise<AuthResult> {
  const user = await User.create({ name: 'Guest', isGuest: true });
  return issueTokens(user, userAgent);
}

/**
 * Rotates a refresh token. Each token can be used exactly once. Presenting an already-rotated
 * token (reuse) revokes the whole family, since it signals the token may have been stolen.
 */
export async function refresh(token: string | undefined, userAgent?: string): Promise<AuthResult> {
  if (!token) throw Errors.unauthorized('Missing refresh token');
  const payload = verifyRefreshToken(token);
  if (!payload) throw Errors.unauthorized('Invalid refresh token');

  const user = await User.findById(payload.userId).select('+refreshSessions');
  if (!user) throw Errors.unauthorized('Invalid refresh token');
  const session = user.refreshSessions.find((s) => s.family === payload.family);
  if (!session) throw Errors.unauthorized('Refresh session revoked');

  // Atomically consume the current jti: if another request rotated it first, this match fails.
  const consumed = await User.updateOne(
    { _id: user._id, refreshSessions: { $elemMatch: { family: payload.family, jti: payload.jti } } },
    { $pull: { refreshSessions: { family: payload.family } } },
  );
  if (consumed.modifiedCount !== 1) {
    await User.updateOne({ _id: user._id }, { $pull: { refreshSessions: { family: payload.family } } });
    logger.warn({ userId: user._id.toString() }, 'refresh token reuse detected: family revoked');
    throw Errors.unauthorized('Refresh token reuse detected');
  }
  return issueTokens(user, userAgent, payload.family);
}

export async function logout(token: string | undefined) {
  if (!token) return;
  const payload = verifyRefreshToken(token);
  if (!payload) return;
  await User.updateOne({ _id: payload.userId }, { $pull: { refreshSessions: { family: payload.family } } });
}

export async function changePassword(userId: string, currentPassword: string, newPassword: string) {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user) throw Errors.notFound('User');
  if (!user.passwordHash || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
  }
  user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await user.save();
  // Revoke all refresh sessions after a password change.
  await User.updateOne({ _id: userId }, { $set: { refreshSessions: [] } });
}
