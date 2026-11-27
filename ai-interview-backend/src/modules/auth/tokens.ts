import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';

export interface AccessPayload {
  userId: string;
  isGuest: boolean;
}

export function signAccessToken(p: AccessPayload): string {
  return jwt.sign({ sub: p.userId, guest: p.isGuest, typ: 'access' }, env.JWT_ACCESS_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    algorithm: 'HS256',
  });
}

export function verifyAccessToken(token: string): AccessPayload | null {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (decoded.typ !== 'access' || typeof decoded.sub !== 'string') return null;
    return { userId: decoded.sub, isGuest: !!decoded.guest };
  } catch {
    return null;
  }
}

export interface RefreshPayload {
  userId: string;
  family: string;
  jti: string;
}

export function signRefreshToken(userId: string, family: string = randomUUID()): { token: string } & RefreshPayload {
  const jti = randomUUID();
  const token = jwt.sign({ sub: userId, fam: family, typ: 'refresh' }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.REFRESH_TOKEN_TTL_SECONDS,
    algorithm: 'HS256',
    jwtid: jti,
  });
  return { token, userId, family, jti };
}

export function verifyRefreshToken(token: string): RefreshPayload | null {
  try {
    const d = jwt.verify(token, env.JWT_REFRESH_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (d.typ !== 'refresh' || typeof d.sub !== 'string' || typeof d.fam !== 'string' || typeof d.jti !== 'string') {
      return null;
    }
    return { userId: d.sub, family: d.fam, jti: d.jti };
  } catch {
    return null;
  }
}
