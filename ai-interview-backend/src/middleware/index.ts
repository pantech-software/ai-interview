import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodType, type z } from 'zod';
import mongoose from 'mongoose';
import { AppError, Errors } from '../lib/errors.js';
import { kv } from '../lib/kv.js';
import { logger } from '../lib/logger.js';
import { verifyAccessToken } from '../modules/auth/tokens.js';

export interface AuthContext {
  userId: string;
  isGuest: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      auth?: AuthContext;
    }
  }
}

export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.header('x-request-id');
  req.requestId = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader('x-request-id', req.requestId);
  next();
};

function readBearer(req: Request): string | null {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

export const requireAuth: RequestHandler = (req, _res, next) => {
  const token = readBearer(req);
  if (!token) return next(Errors.unauthorized());
  const payload = verifyAccessToken(token);
  if (!payload) return next(Errors.unauthorized('Invalid or expired access token'));
  req.auth = payload;
  next();
};

/** Attaches auth when a valid bearer token is present but never rejects. */
export const optionalAuth: RequestHandler = (req, _res, next) => {
  const token = readBearer(req);
  if (token) {
    const payload = verifyAccessToken(token);
    if (payload) req.auth = payload;
  }
  next();
};

export function auth(req: Request): AuthContext {
  if (!req.auth) throw Errors.unauthorized();
  return req.auth;
}

export function parse<S extends ZodType>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw Errors.validation(
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

/** Fixed-window rate limiter backed by the shared KV store (Redis in production). */
export function rateLimit(opts: {
  name: string;
  max: number;
  windowSeconds: number;
  key?: (req: Request) => string;
}): RequestHandler {
  return async (req, res, next) => {
    try {
      const subject = opts.key?.(req) ?? req.auth?.userId ?? req.ip ?? 'unknown';
      const bucket = Math.floor(Date.now() / 1000 / opts.windowSeconds);
      const { value, ttlSeconds } = await kv().incr(`rl:${opts.name}:${subject}:${bucket}`, opts.windowSeconds);
      res.setHeader('RateLimit-Limit', String(opts.max));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, opts.max - value)));
      if (value > opts.max) {
        res.setHeader('Retry-After', String(ttlSeconds));
        return next(Errors.rateLimited(ttlSeconds));
      }
      next();
    } catch (err) {
      // Fail open on KV outage: availability over strict limiting, but log loudly.
      logger.error({ err }, 'rate limiter unavailable');
      next();
    }
  };
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`));
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  let appErr: AppError;
  if (err instanceof AppError) {
    appErr = err;
  } else if (err instanceof ZodError) {
    appErr = Errors.validation(err.issues);
  } else if (err instanceof mongoose.Error.CastError) {
    appErr = Errors.notFound();
  } else if (err instanceof mongoose.Error.ValidationError) {
    appErr = Errors.validation(Object.values(err.errors).map((e) => ({ path: e.path, message: e.message })));
  } else if (typeof err === 'object' && err && (err as { type?: string }).type === 'entity.parse.failed') {
    appErr = Errors.validation(null, 'Malformed JSON body');
  } else if (typeof err === 'object' && err && (err as { code?: number }).code === 11000) {
    appErr = new AppError(409, 'CONFLICT', 'Duplicate resource');
  } else {
    appErr = new AppError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }

  if (appErr.status >= 500) {
    logger.error({ err, requestId: req.requestId, path: req.path }, 'request failed');
  } else {
    logger.debug({ code: appErr.code, requestId: req.requestId, path: req.path }, 'request rejected');
  }

  res.status(appErr.status).json({
    error: {
      code: appErr.code,
      message: appErr.message,
      ...(appErr.details !== undefined ? { details: appErr.details } : {}),
      ...(appErr.retryable ? { retryable: true } : {}),
    },
    requestId: req.requestId,
  });
}
