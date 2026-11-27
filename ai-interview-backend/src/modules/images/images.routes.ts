import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { Errors } from '../../lib/errors.js';
import { auth, parse, rateLimit, requireAuth } from '../../middleware/index.js';
import { deleteAvatar, generateAvatar, getAvatar, imageStatus } from './images.service.js';

const AvatarSchema = z.object({ style: z.string().trim().max(200).optional() }).strict().default({});

export const imagesRouter = Router();
imagesRouter.use(requireAuth);

const imageLimiter = rateLimit({ name: 'image', max: 5, windowSeconds: Math.max(env.RATE_LIMIT_WINDOW_SECONDS, 600) });

imagesRouter.get('/status', (_req, res) => {
  res.json(imageStatus());
});

imagesRouter.post('/avatar', imageLimiter, async (req, res) => {
  const body = parse(AvatarSchema, req.body ?? {});
  await generateAvatar(auth(req).userId, body.style);
  res.status(201).json({ hasAvatar: true });
});

imagesRouter.get('/avatar', async (req, res) => {
  const img = await getAvatar(auth(req).userId);
  if (!img) throw Errors.notFound('Avatar');
  res.setHeader('Content-Type', img.contentType);
  res.setHeader('Content-Length', String(img.data.length));
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.end(img.data);
});

imagesRouter.delete('/avatar', async (req, res) => {
  await deleteAvatar(auth(req).userId);
  res.status(204).end();
});
