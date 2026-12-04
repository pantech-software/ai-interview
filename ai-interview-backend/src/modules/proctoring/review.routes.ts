/**
 * /api/v1/review — HR / admin proctoring review. requireRole() re-reads the caller's role from
 * the database on every request. Candidates (and guests) always get 403.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { Errors } from '../../lib/errors.js';
import { isObjectId } from '../../lib/util.js';
import { auth, parse, requireAuth, requireRole } from '../../middleware/index.js';
import { EVENT_REVIEW_STATUSES, SESSION_REVIEW_STATUSES } from '../../models/Proctoring.js';
import { USER_ROLES, User, serializeUser } from '../../models/User.js';
import * as review from './review.service.js';

const ListSchema = z.object({
  q: z.string().trim().max(100).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  status: z.enum(['finished', 'all']).default('finished'),
  severity: z.enum(['red', 'warning']).optional(),
  reviewStatus: z.enum(SESSION_REVIEW_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const EventReviewSchema = z
  .object({ status: z.enum(EVENT_REVIEW_STATUSES), note: z.string().trim().max(4000).optional() })
  .strict();
const NoteSchema = z
  .object({ text: z.string().trim().min(1).max(4000), eventId: z.string().refine(isObjectId).nullable().optional() })
  .strict();
const SessionReviewSchema = z.object({ reviewStatus: z.enum(SESSION_REVIEW_STATUSES) }).strict();
const ExportSchema = z.object({ format: z.enum(['json', 'csv']).default('json') });

function ctx(req: Request) {
  const a = auth(req);
  return { reviewerId: a.userId, role: a.role ?? 'reviewer', req };
}
function sid(req: Request) {
  const id = String(req.params.id);
  if (!isObjectId(id)) throw Errors.notFound('Proctored interview');
  return id;
}
/** Absolute API base for signed media URLs, honouring the proxy (trust proxy is set). */
function apiBase(req: Request) {
  return `${req.protocol}://${req.get('host')}/api/v1`;
}

export const reviewRouter = Router();
reviewRouter.use(requireAuth, requireRole('reviewer', 'admin'));

reviewRouter.get('/sessions', async (req, res) => {
  res.json(await review.listReviewSessions(parse(ListSchema, req.query)));
});

reviewRouter.get('/sessions/:id', async (req, res) => {
  res.json(await review.reviewDetail(ctx(req), sid(req)));
});

reviewRouter.post('/sessions/:id/media', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await review.grantMedia(ctx(req), sid(req), apiBase(req)));
});

reviewRouter.patch('/sessions/:id', async (req, res) => {
  const body = parse(SessionReviewSchema, req.body);
  res.json(await review.setSessionReview(ctx(req), sid(req), body.reviewStatus));
});

reviewRouter.post('/sessions/:id/notes', async (req, res) => {
  res.status(201).json({ note: await review.addNote(ctx(req), sid(req), parse(NoteSchema, req.body)) });
});

reviewRouter.get('/sessions/:id/export', async (req, res) => {
  const { format } = parse(ExportSchema, req.query);
  const out = await review.exportReport(ctx(req), sid(req), format);
  res.setHeader('Content-Type', out.contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `attachment; filename="proctoring-report-${sid(req)}.${format}"`);
  res.send(out.body);
});

reviewRouter.patch('/events/:eventId', async (req, res) => {
  const body = parse(EventReviewSchema, req.body);
  res.json({ event: await review.updateEventReview(ctx(req), String(req.params.eventId), body) });
});

reviewRouter.delete('/sessions/:id/media', requireRole('admin'), async (req, res) => {
  await review.deleteMedia(ctx(req), sid(req));
  res.status(204).end();
});

// ---------------------------------------------------------------------------------------------
// /api/v1/admin — role management (admin only)
// ---------------------------------------------------------------------------------------------
const UserListSchema = z.object({ q: z.string().trim().max(100).optional() });
const RoleSchema = z.object({ role: z.enum(USER_ROLES) }).strict();

export const adminRouter = Router();
adminRouter.use(requireAuth, requireRole('admin'));

adminRouter.get('/users', async (req, res) => {
  const { q } = parse(UserListSchema, req.query);
  const filter = q
    ? { isGuest: false, $or: [{ name: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { email: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }] }
    : { isGuest: false };
  const users = await User.find(filter).sort({ createdAt: -1 }).limit(50);
  res.json({ users: users.map(serializeUser) });
});

adminRouter.patch('/users/:userId/role', async (req, res) => {
  const { role } = parse(RoleSchema, req.body);
  const userId = String(req.params.userId);
  if (!isObjectId(userId)) throw Errors.notFound('User');
  if (userId === auth(req).userId) throw Errors.forbidden('You cannot change your own role');
  const user = await User.findOneAndUpdate({ _id: userId, isGuest: false }, { $set: { role } }, { returnDocument: 'after' });
  if (!user) throw Errors.notFound('User');
  res.json({ user: serializeUser(user) });
});
