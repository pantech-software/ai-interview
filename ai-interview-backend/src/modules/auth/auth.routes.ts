import { Router, type Response } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { optionalAuth, parse, rateLimit } from '../../middleware/index.js';
import { serializeUser } from '../../models/User.js';
import * as authService from './auth.service.js';

export const REFRESH_COOKIE = 'rt';
const COOKIE_PATH = '/api/v1/auth';

const RegisterSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
});
const LoginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
});

function sendAuth(res: Response, result: authService.AuthResult, status = 200) {
  res.cookie(REFRESH_COOKIE, result.refreshToken, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: env.COOKIE_SECURE ? 'none' : 'lax',
    path: COOKIE_PATH,
    maxAge: env.REFRESH_TOKEN_TTL_SECONDS * 1000,
  });
  res.status(status).json({ user: serializeUser(result.user), accessToken: result.accessToken });
}

export const authRouter = Router();
const authLimiter = rateLimit({
  name: 'auth',
  max: env.RATE_LIMIT_AUTH_MAX,
  windowSeconds: env.RATE_LIMIT_WINDOW_SECONDS,
  key: (req) => req.ip ?? 'unknown',
});

authRouter.post('/register', authLimiter, optionalAuth, async (req, res) => {
  const body = parse(RegisterSchema, req.body);
  const result = await authService.register(body, {
    guestUserId: req.auth?.isGuest ? req.auth.userId : undefined,
    userAgent: req.header('user-agent'),
  });
  sendAuth(res, result, 201);
});

authRouter.post('/login', authLimiter, async (req, res) => {
  const body = parse(LoginSchema, req.body);
  sendAuth(res, await authService.login(body, req.header('user-agent')));
});

authRouter.post('/guest', authLimiter, async (req, res) => {
  sendAuth(res, await authService.createGuest(req.header('user-agent')), 201);
});

authRouter.post('/refresh', async (req, res) => {
  const result = await authService.refresh(req.cookies?.[REFRESH_COOKIE], req.header('user-agent'));
  sendAuth(res, result);
});

authRouter.post('/logout', async (req, res) => {
  await authService.logout(req.cookies?.[REFRESH_COOKIE]);
  res.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
  res.status(204).end();
});
