/**
 * Short-lived signed media tokens for the local storage driver. A <video>/<img> element cannot
 * send an Authorization header, so after the review API has authorized the reviewer (and logged
 * the access) it hands out URLs carrying an HMAC-signed token bound to one object, one reviewer
 * and an expiry. Tokens are not guessable and expire quickly; there are no public URLs.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';

export interface MediaClaims {
  /** seg = recording segment, snap = event snapshot */
  kind: 'seg' | 'snap';
  /** segment id or event id */
  id: string;
  sessionId: string;
  reviewerId: string;
  /** expiry, epoch seconds */
  exp: number;
}

function secret(): string {
  // Dev/test fallback derived from the JWT secret; production requires MEDIA_SIGNING_SECRET (env.ts).
  return env.MEDIA_SIGNING_SECRET ?? `media:${env.JWT_ACCESS_SECRET}`;
}

const b64 = (buf: Buffer) => buf.toString('base64url');

export function signMediaToken(claims: Omit<MediaClaims, 'exp'>, ttlSeconds = env.RECORDING_SIGNED_URL_TTL_SECONDS): { token: string; expiresAt: Date } {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = b64(Buffer.from(JSON.stringify({ ...claims, exp })));
  const sig = b64(createHmac('sha256', secret()).update(payload).digest());
  return { token: `${payload}.${sig}`, expiresAt: new Date(exp * 1000) };
}

export function verifyMediaToken(token: string): MediaClaims | null {
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  const expected = createHmac('sha256', secret()).update(payload).digest();
  let given: Buffer;
  try {
    given = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as MediaClaims;
    if ((c.kind !== 'seg' && c.kind !== 'snap') || typeof c.id !== 'string' || typeof c.exp !== 'number') return null;
    if (c.exp < Math.floor(Date.now() / 1000)) return null;
    return c;
  } catch {
    return null;
  }
}
