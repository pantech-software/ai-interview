import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { Errors } from '../../lib/errors.js';
import { auth, parse, requireAuth } from '../../middleware/index.js';
import { InterviewAnalysis } from '../../models/InterviewAnalysis.js';
import { InterviewConfig } from '../../models/InterviewConfig.js';
import { InterviewMessage } from '../../models/InterviewMessage.js';
import { InterviewReport } from '../../models/InterviewReport.js';
import { InterviewSession, serializeSession } from '../../models/InterviewSession.js';
import { UsageLog } from '../../models/UsageLog.js';
import { User, serializeUser } from '../../models/User.js';
import { changePassword } from '../auth/auth.service.js';
import { LANGUAGE_CODES } from '../engine/catalog.js';
import { usageSummary } from '../usage/usage.service.js';

const PatchSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  preferences: z
    .object({
      language: z.enum(LANGUAGE_CODES).optional(),
      inputMode: z.enum(['text', 'voice']).optional(),
      autoPlayVoice: z.boolean().optional(),
      voiceId: z.string().trim().regex(/^[\w-]{1,64}$/).nullable().optional(),
    })
    .optional(),
});

const PasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128),
});

export const usersRouter = Router();
usersRouter.use(requireAuth);

usersRouter.get('/me', async (req, res) => {
  const user = await User.findById(auth(req).userId);
  if (!user) throw Errors.unauthorized('Account no longer exists');
  res.json({ user: serializeUser(user) });
});

usersRouter.patch('/me', async (req, res) => {
  const body = parse(PatchSchema, req.body);
  const set: Record<string, unknown> = {};
  if (body.name !== undefined) set.name = body.name;
  for (const [k, v] of Object.entries(body.preferences ?? {})) if (v !== undefined) set[`preferences.${k}`] = v;
  const user = await User.findByIdAndUpdate(auth(req).userId, { $set: set }, { returnDocument: 'after', runValidators: true });
  if (!user) throw Errors.unauthorized('Account no longer exists');
  res.json({ user: serializeUser(user) });
});

usersRouter.post('/me/password', async (req, res) => {
  const body = parse(PasswordSchema, req.body);
  await changePassword(auth(req).userId, body.currentPassword, body.newPassword);
  res.status(204).end();
});

usersRouter.get('/me/stats', async (req, res) => {
  const uid = new Types.ObjectId(auth(req).userId);
  const [statusCounts, scoreAgg, byType, recent] = await Promise.all([
    InterviewSession.aggregate<{ _id: string; n: number }>([{ $match: { userId: uid } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    InterviewReport.aggregate<{ avg: number; best: number; n: number }>([
      { $match: { userId: uid } },
      { $group: { _id: null, avg: { $avg: '$overallScore' }, best: { $max: '$overallScore' }, n: { $sum: 1 } } },
    ]),
    InterviewSession.aggregate<{ _id: string; n: number; avgScore: number | null }>([
      { $match: { userId: uid } },
      { $group: { _id: '$config.interviewType', n: { $sum: 1 }, avgScore: { $avg: '$overallScore' } } },
      { $sort: { n: -1 } },
    ]),
    InterviewSession.find({ userId: uid }).sort({ createdAt: -1 }).limit(5),
  ]);
  const count = (s: string) => statusCounts.find((c) => c._id === s)?.n ?? 0;
  res.json({
    stats: {
      totalInterviews: statusCounts.reduce((a, c) => a + c.n, 0),
      completed: count('completed'),
      inProgress: count('in_progress'),
      endedEarly: count('ended_early'),
      evaluated: scoreAgg[0]?.n ?? 0,
      averageScore: scoreAgg[0] ? Math.round(scoreAgg[0].avg) : null,
      bestScore: scoreAgg[0]?.best ?? null,
      byType: byType.map((t) => ({ interviewType: t._id, count: t.n, averageScore: t.avgScore === null ? null : Math.round(t.avgScore) })),
      recent: recent.map(serializeSession),
    },
  });
});

usersRouter.delete('/me', async (req, res) => {
  const { userId } = auth(req);
  const sessionIds = (await InterviewSession.find({ userId }, { _id: 1 }).lean()).map((s) => s._id);
  await Promise.all([
    InterviewMessage.deleteMany({ sessionId: { $in: sessionIds } }),
    InterviewAnalysis.deleteMany({ sessionId: { $in: sessionIds } }),
    InterviewReport.deleteMany({ userId }),
    InterviewConfig.deleteMany({ userId }),
    UsageLog.deleteMany({ userId }),
  ]);
  await InterviewSession.deleteMany({ userId });
  await User.deleteOne({ _id: userId });
  res.clearCookie('rt', { path: '/api/v1/auth' });
  res.status(204).end();
});

export const usageRouter = Router();
usageRouter.use(requireAuth);
usageRouter.get('/', async (req, res) => {
  res.json({ usage: await usageSummary(auth(req).userId) });
});
