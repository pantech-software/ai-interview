import { randomUUID } from 'node:crypto';
import type { QueryFilter } from "mongoose";
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { InterviewSession, type InterviewSessionDoc } from '../../models/InterviewSession.js';

/**
 * Per-session turn lock stored on the session document. Acquisition is a single atomic
 * findOneAndUpdate guarded by the caller's state predicate, so at most one turn per session
 * is processed at a time across all server instances. The lease is renewed by a heartbeat
 * while processing; if the process dies, the lease expires and the session becomes usable again.
 */
export async function acquireTurnLock(
  filter: QueryFilter<InterviewSessionDoc>,
  stage: string,
): Promise<{ token: string; session: InterviewSessionDoc } | null> {
  const token = randomUUID();
  const now = new Date();
  const session = await InterviewSession.findOneAndUpdate(
    { ...filter, $or: [{ lock: null }, { 'lock.expiresAt': { $lte: now } }] },
    { $set: { lock: { token, stage, expiresAt: new Date(now.getTime() + env.TURN_LOCK_TTL_MS) } } },
    { returnDocument: 'after' },
  );
  return session ? { token, session } : null;
}

export async function releaseTurnLock(sessionId: unknown, token: string) {
  try {
    await InterviewSession.updateOne({ _id: sessionId, 'lock.token': token }, { $set: { lock: null } });
  } catch (err) {
    logger.error({ err, sessionId }, 'failed to release turn lock (it will expire)');
  }
}

export function startLockHeartbeat(sessionId: unknown, token: string): () => void {
  const interval = setInterval(
    () => {
      InterviewSession.updateOne(
        { _id: sessionId, 'lock.token': token },
        { $set: { 'lock.expiresAt': new Date(Date.now() + env.TURN_LOCK_TTL_MS) } },
      ).catch((err) => logger.warn({ err }, 'lock heartbeat failed'));
    },
    Math.max(1000, Math.floor(env.TURN_LOCK_TTL_MS / 3)),
  );
  interval.unref();
  return () => clearInterval(interval);
}

export function isLocked(session: InterviewSessionDoc, now = new Date()) {
  return !!(session.lock && session.lock.expiresAt > now);
}
