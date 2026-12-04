/**
 * /api/v1/proctoring — candidate-side proctoring (consent, recording upload, alerts) and the
 * signed media stream used by the review player. Candidate routes are owner-scoped (404 for
 * sessions that are not the caller's) and never return recordings.
 */
import express, { Router, type Request } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { isObjectId } from '../../lib/util.js';
import { auth, parse, rateLimit, requireAuth } from '../../middleware/index.js';
import { PROCTORING_EVENT_TYPES, ProctoringEvent, RecordingSegment } from '../../models/Proctoring.js';
import { recordEvent, serializeEvent, storeSnapshot } from './events.service.js';
import { verifyMediaToken } from './mediaToken.js';
import {
  candidateStatus,
  completeSegment,
  createSegment,
  giveConsent,
  proctoringConfig,
  reportClient,
  storeChunk,
} from './recording.service.js';
import { storage, type ByteRange } from './storage.js';

const isoDate = z.coerce.date().refine((d) => !Number.isNaN(d.getTime()), 'Invalid date');

const ConsentSchema = z.object({ accepted: z.literal(true), consentVersion: z.string().trim().min(1).max(50) }).strict();
const ClientSchema = z
  .object({ faceModel: z.string().max(200).optional(), objectModel: z.string().max(200).optional() })
  .strict();
const SegmentSchema = z
  .object({
    mimeType: z.string().trim().min(1).max(120),
    startedAt: isoDate,
    width: z.number().int().min(1).max(8192).nullable().optional(),
    height: z.number().int().min(1).max(8192).nullable().optional(),
    hasAudio: z.boolean().default(true),
  })
  .strict();
const CompleteSchema = z
  .object({
    expectedChunks: z.number().int().min(0).max(100_000),
    durationMs: z.number().int().min(0).max(24 * 3600_000).nullable().optional(),
    endedAt: isoDate.nullable().optional(),
    reason: z.string().trim().max(60).nullable().optional(),
  })
  .strict();
const CLIENT_TYPES = PROCTORING_EVENT_TYPES.filter((t) => t !== 'repeated_suspicious_object') as [
  Exclude<(typeof PROCTORING_EVENT_TYPES)[number], 'repeated_suspicious_object'>,
  ...Exclude<(typeof PROCTORING_EVENT_TYPES)[number], 'repeated_suspicious_object'>[],
];
const EventSchema = z
  .object({
    clientEventId: z.string().regex(/^[\w-]{8,64}$/),
    type: z.enum(CLIENT_TYPES),
    startedAt: isoDate,
    endedAt: isoDate.nullable().optional(),
    durationMs: z.number().int().min(0).max(24 * 3600_000).nullable().optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
    segmentId: z.string().refine(isObjectId, 'Invalid segmentId').nullable().optional(),
    videoOffsetMs: z.number().int().min(0).max(24 * 3600_000).nullable().optional(),
  })
  .strict();

function sid(req: Request) {
  const id = String(req.params.id);
  if (!isObjectId(id)) throw Errors.notFound('Interview session');
  return id;
}

export const proctoringRouter = Router();

// ---------------------------------------------------------------------------------------------
// Signed media stream (no bearer token: <video>/<img> cannot send one; the token is the grant)
// ---------------------------------------------------------------------------------------------
const mediaLimiter = rateLimit({ name: 'media', max: 1200, windowSeconds: 60, key: (req) => req.ip ?? 'unknown' });

export function parseRange(header: string | undefined, size: number): ByteRange | 'invalid' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

proctoringRouter.get('/media/:token', mediaLimiter, async (req, res) => {
  const claims = verifyMediaToken(String(req.params.token));
  if (!claims) throw new AppError(403, 'MEDIA_TOKEN_INVALID', 'This media link is invalid or has expired');
  let key: string | null | undefined;
  let contentType = 'application/octet-stream';
  if (claims.kind === 'seg') {
    const seg = await RecordingSegment.findOne({ _id: claims.id, sessionId: claims.sessionId }).lean();
    key = seg && ['ready', 'partial'].includes(seg.status) ? seg.storageKey : null;
    contentType = seg?.mimeType.split(';')[0] ?? contentType;
  } else {
    const ev = await ProctoringEvent.findOne({ _id: claims.id, sessionId: claims.sessionId }).lean();
    key = ev?.snapshot?.storageKey;
    contentType = 'image/jpeg';
  }
  if (!key) throw Errors.notFound('Media');
  const size = await storage().size(key);
  if (size == null) throw Errors.notFound('Media');

  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  // The reviewer UI runs on another origin; the token, not the origin, is the access control.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Content-Disposition', 'inline');

  const range = parseRange(req.header('range'), size);
  if (range === 'invalid') {
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).end();
  }
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader('Content-Length', String(range.end - range.start + 1));
  } else {
    res.setHeader('Content-Length', String(size));
  }
  if (req.method === 'HEAD') return res.end();
  const stream = await storage().get(key, range ?? undefined);
  stream.on('error', () => res.destroy());
  req.on('close', () => stream.destroy());
  stream.pipe(res);
});

// ---------------------------------------------------------------------------------------------
// Candidate routes
// ---------------------------------------------------------------------------------------------
const candidate = Router();
candidate.use(requireAuth);

candidate.get('/config', (_req, res) => {
  res.json({ config: proctoringConfig() });
});

candidate.get('/sessions/:id', async (req, res) => {
  res.json({ proctoring: await candidateStatus(auth(req).userId, sid(req)) });
});

candidate.post('/sessions/:id/consent', async (req, res) => {
  const body = parse(ConsentSchema, req.body);
  const p = await giveConsent(auth(req).userId, sid(req), body, { ip: req.ip, userAgent: req.header('user-agent') });
  res.status(201).json({ consent: { acceptedAt: p.consent.acceptedAt, version: p.consent.version } });
});

candidate.post('/sessions/:id/client', async (req, res) => {
  await reportClient(auth(req).userId, sid(req), parse(ClientSchema, req.body), req.header('user-agent'));
  res.status(204).end();
});

candidate.post('/sessions/:id/segments', async (req, res) => {
  const seg = await createSegment(auth(req).userId, sid(req), parse(SegmentSchema, req.body));
  res.status(201).json({ segment: { id: seg._id.toString(), index: seg.index, status: seg.status } });
});

const uploadLimiter = rateLimit({ name: 'rec-upload', max: 600, windowSeconds: 60 });
const rawChunk = express.raw({ type: () => true, limit: env.RECORDING_MAX_CHUNK_BYTES });
const rawSnapshot = express.raw({ type: () => true, limit: env.RECORDING_MAX_SNAPSHOT_BYTES });

candidate.put('/sessions/:id/segments/:segmentId/chunks/:seq', uploadLimiter, rawChunk, async (req, res) => {
  const seq = Number(req.params.seq);
  if (!Number.isInteger(seq) || seq < 0 || seq > 100_000) throw Errors.validation([{ path: 'seq', message: 'Invalid sequence number' }]);
  const offsetHeader = req.header('x-chunk-end-offset-ms');
  const endOffsetMs = offsetHeader && /^\d{1,9}$/.test(offsetHeader) ? Number(offsetHeader) : null;
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const result = await storeChunk(auth(req).userId, sid(req), String(req.params.segmentId), seq, body, endOffsetMs);
  res.status(result.duplicate ? 200 : 201).json({ seq, ...result });
});

candidate.post('/sessions/:id/segments/:segmentId/complete', async (req, res) => {
  const segment = await completeSegment(auth(req).userId, sid(req), String(req.params.segmentId), parse(CompleteSchema, req.body));
  res.json({ segment });
});

candidate.post('/sessions/:id/events', async (req, res) => {
  const body = parse(EventSchema, req.body);
  const { event, escalation, created } = await recordEvent(auth(req).userId, sid(req), body);
  res.status(created ? 201 : 200).json({ event: serializeEvent(event), escalation: escalation ? serializeEvent(escalation) : null });
});

candidate.put('/sessions/:id/events/:clientEventId/snapshot', uploadLimiter, rawSnapshot, async (req, res) => {
  const clientEventId = String(req.params.clientEventId);
  if (!/^[\w-]{8,64}$/.test(clientEventId)) throw Errors.notFound('Proctoring event');
  const capturedHeader = req.header('x-captured-at');
  const capturedAt = capturedHeader && !Number.isNaN(Date.parse(capturedHeader)) ? new Date(capturedHeader) : new Date();
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const result = await storeSnapshot(auth(req).userId, sid(req), clientEventId, body, capturedAt);
  res.status(result.duplicate ? 200 : 201).json(result);
});

proctoringRouter.use(candidate);

/** Paths with their own limiter, excluded from the global API limiter. */
export function isProctoringUploadPath(path: string) {
  return /^\/proctoring\/(media\/|sessions\/[^/]+\/(segments\/[^/]+\/chunks\/|events\/[^/]+\/snapshot))/.test(path);
}
