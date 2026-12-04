/**
 * HR / admin review of proctored interviews. Every function here is reached only through
 * requireRole('reviewer', 'admin'); every access to monitoring data is written to
 * recording_access_logs.
 */
import type { Request } from 'express';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { InterviewSession, serializeSession } from '../../models/InterviewSession.js';
import {
  ACCESS_ACTIONS,
  ProctoringEvent,
  ProctoringSession,
  RecordingAccessLog,
  RecordingSegment,
  ReviewNote,
  type EventReviewStatus,
  type RecordingSegmentDoc,
} from '../../models/Proctoring.js';
import { User } from '../../models/User.js';
import { serializeEvent, type EventDTO } from './events.service.js';
import { signMediaToken } from './mediaToken.js';
import { deleteSessionMedia } from './recording.service.js';
import { storage } from './storage.js';

export const REVIEW_DISCLAIMER =
  'Automated alerts are indicators produced by computer-vision models and browser events. They are not ' +
  'evidence of misconduct on their own and must be reviewed by a person. No facial recognition, identity ' +
  'matching, emotion or honesty inference is performed.';

type Ctx = { reviewerId: string; role: string; req: Request };

async function reviewerName(id: string) {
  return (await User.findById(id).select('name').lean())?.name ?? '';
}

export async function logAccess(ctx: Ctx, sessionId: string | Types.ObjectId, action: (typeof ACCESS_ACTIONS)[number], targetId: string | null = null) {
  await RecordingAccessLog.create({
    sessionId,
    reviewerId: ctx.reviewerId,
    reviewerName: await reviewerName(ctx.reviewerId),
    role: ctx.role,
    action,
    targetId,
    ip: ctx.req.ip ?? null,
    userAgent: ctx.req.header('user-agent')?.slice(0, 400) ?? null,
  });
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface ListQuery {
  q?: string;
  from?: Date;
  to?: Date;
  status: 'finished' | 'all';
  severity?: 'red' | 'warning';
  reviewStatus?: 'pending' | 'in_review' | 'reviewed';
  page: number;
  limit: number;
}

export async function listReviewSessions(q: ListQuery) {
  const filter: Record<string, unknown> = {};
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q.trim()), 'i');
    const users = await User.find({ $or: [{ name: rx }, { email: rx }] }).select('_id').limit(500).lean();
    filter.userId = { $in: users.map((u) => u._id) };
  }
  if (q.from || q.to) {
    filter.createdAt = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  }
  if (q.severity === 'red') filter['counts.red'] = { $gt: 0 };
  if (q.severity === 'warning') filter['counts.warning'] = { $gt: 0 };
  if (q.reviewStatus) filter.reviewStatus = q.reviewStatus;
  if (q.status === 'finished') {
    const finished = await InterviewSession.find({ status: { $in: ['completed', 'ended_early'] } }).select('_id').lean();
    filter.sessionId = { $in: finished.map((s) => s._id) };
  }

  const [items, total] = await Promise.all([
    ProctoringSession.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    ProctoringSession.countDocuments(filter),
  ]);
  const sessionIds = items.map((p) => p.sessionId);
  const [sessions, users, pending, segments] = await Promise.all([
    InterviewSession.find({ _id: { $in: sessionIds } }),
    User.find({ _id: { $in: items.map((p) => p.userId) } }).select('name email isGuest').lean(),
    ProctoringEvent.aggregate<{ _id: Types.ObjectId; n: number }>([
      { $match: { sessionId: { $in: sessionIds }, reviewStatus: 'pending' } },
      { $group: { _id: '$sessionId', n: { $sum: 1 } } },
    ]),
    RecordingSegment.aggregate<{ _id: Types.ObjectId; n: number; durationMs: number; statuses: string[] }>([
      { $match: { sessionId: { $in: sessionIds } } },
      { $group: { _id: '$sessionId', n: { $sum: 1 }, durationMs: { $sum: '$durationMs' }, statuses: { $addToSet: '$status' } } },
    ]),
  ]);
  const byId = <T extends { _id: Types.ObjectId }>(arr: T[]) => new Map(arr.map((x) => [x._id.toString(), x]));
  const sMap = new Map(sessions.map((s) => [s._id.toString(), s]));
  const uMap = byId(users);
  const pMap = byId(pending);
  const segMap = byId(segments);

  return {
    total,
    page: q.page,
    limit: q.limit,
    items: items.map((p) => {
      const sid = p.sessionId.toString();
      const s = sMap.get(sid);
      const u = uMap.get(p.userId.toString());
      const seg = segMap.get(sid);
      return {
        sessionId: sid,
        candidate: { id: p.userId.toString(), name: u?.name ?? 'Unknown', email: u?.email ?? null, isGuest: u?.isGuest ?? false },
        interview: s
          ? {
              title: s.config.title ?? null,
              subject: s.config.subject,
              interviewType: s.config.interviewType,
              status: s.status,
              startedAt: s.startedAt,
              completedAt: s.completedAt,
            }
          : null,
        consentAt: p.consent.acceptedAt,
        counts: { red: p.counts?.red ?? 0, warning: p.counts?.warning ?? 0, pendingReview: pMap.get(sid)?.n ?? 0 },
        reviewStatus: p.reviewStatus,
        recording: { segments: seg?.n ?? 0, durationMs: seg?.durationMs ?? 0, statuses: seg?.statuses ?? [] },
        mediaDeleted: !!p.mediaDeletedAt,
        createdAt: p.createdAt,
      };
    }),
  };
}

function serializeSegment(s: RecordingSegmentDoc) {
  return {
    id: s._id.toString(),
    index: s.index,
    mimeType: s.mimeType,
    startedAt: s.startedAt,
    endedAt: s.endedAt ?? null,
    durationMs: s.durationMs ?? 0,
    status: s.status,
    endReason: s.endReason ?? null,
    bytes: s.bytes ?? 0,
    seekable: !!s.seekable,
    missingChunks: s.missingChunks ?? [],
    receivedChunks: s.receivedChunks,
    expectedChunks: s.expectedChunks ?? null,
    width: s.width ?? null,
    height: s.height ?? null,
    playable: !!s.storageKey && ['ready', 'partial'].includes(s.status),
  };
}

async function loadReviewTarget(sessionId: string) {
  if (!Types.ObjectId.isValid(sessionId)) throw Errors.notFound('Proctored interview');
  const proctoring = await ProctoringSession.findOne({ sessionId });
  if (!proctoring) throw Errors.notFound('Proctored interview');
  const session = await InterviewSession.findById(sessionId).orFail(Errors.notFound('Proctored interview'));
  return { proctoring, session };
}

export async function reviewDetail(ctx: Ctx, sessionId: string) {
  const { proctoring, session } = await loadReviewTarget(sessionId);
  const [candidate, segments, events, notes, access] = await Promise.all([
    User.findById(proctoring.userId).select('name email isGuest createdAt').lean(),
    RecordingSegment.find({ sessionId }).sort({ index: 1 }),
    ProctoringEvent.find({ sessionId }).sort({ startedAt: 1 }),
    ReviewNote.find({ sessionId }).sort({ createdAt: 1 }).lean(),
    RecordingAccessLog.find({ sessionId }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  await logAccess(ctx, sessionId, 'view_session');
  return {
    session: serializeSession(session),
    candidate: candidate
      ? { id: candidate._id.toString(), name: candidate.name, email: candidate.email ?? null, isGuest: candidate.isGuest }
      : null,
    proctoring: {
      consent: { acceptedAt: proctoring.consent.acceptedAt, version: proctoring.consent.version, disclosures: proctoring.consent.disclosures },
      client: proctoring.client ?? null,
      counts: { red: proctoring.counts?.red ?? 0, warning: proctoring.counts?.warning ?? 0 },
      reviewStatus: proctoring.reviewStatus,
      reviewedAt: proctoring.reviewedAt ?? null,
      retainUntil: proctoring.retainUntil ?? null,
      mediaDeletedAt: proctoring.mediaDeletedAt ?? null,
      mediaDeletedReason: proctoring.mediaDeletedReason ?? null,
    },
    segments: segments.map(serializeSegment),
    events: events.map(serializeEvent),
    notes: notes.map((n) => ({
      id: n._id.toString(),
      authorId: n.authorId.toString(),
      authorName: n.authorName,
      eventId: n.eventId?.toString() ?? null,
      text: n.text,
      createdAt: n.createdAt,
    })),
    accessLog: access.map((a) => ({
      reviewerName: a.reviewerName,
      role: a.role,
      action: a.action,
      targetId: a.targetId,
      at: a.createdAt,
    })),
    disclaimer: REVIEW_DISCLAIMER,
  };
}

/**
 * Short-lived URLs for the recording segments and evidence snapshots of one interview.
 * Local storage: signed API URLs (streamed with Range support). S3: presigned GET URLs.
 */
export async function grantMedia(ctx: Ctx, sessionId: string, apiBase: string) {
  const { proctoring } = await loadReviewTarget(sessionId);
  if (proctoring.mediaDeletedAt) throw new AppError(410 as number, 'RECORDING_NOT_READY', 'Recording data for this interview was deleted');
  const ttl = env.RECORDING_SIGNED_URL_TTL_SECONDS;
  const store = storage();
  const urlFor = async (kind: 'seg' | 'snap', id: string, key: string, contentType: string) => {
    if (store.signedUrl) return store.signedUrl(key, ttl, contentType);
    const { token } = signMediaToken({ kind, id, sessionId, reviewerId: ctx.reviewerId }, ttl);
    return `${apiBase}/proctoring/media/${token}`;
  };

  const segments = await RecordingSegment.find({ sessionId, storageKey: { $ne: null }, status: { $in: ['ready', 'partial'] } }).sort({ index: 1 });
  const events = await ProctoringEvent.find({ sessionId, 'snapshot.storageKey': { $exists: true, $ne: null } });
  const result = {
    expiresAt: new Date(Date.now() + ttl * 1000),
    segments: await Promise.all(
      segments.map(async (s) => ({ id: s._id.toString(), url: await urlFor('seg', s._id.toString(), s.storageKey!, s.mimeType.split(';')[0]!) })),
    ),
    snapshots: Object.fromEntries(
      await Promise.all(
        events.map(async (e) => [e._id.toString(), await urlFor('snap', e._id.toString(), e.snapshot!.storageKey!, 'image/jpeg')] as const),
      ),
    ),
  };
  await logAccess(ctx, sessionId, 'stream_recording', `${segments.length} segments, ${events.length} snapshots`);
  return result;
}

export async function updateEventReview(ctx: Ctx, eventId: string, input: { status: EventReviewStatus; note?: string }) {
  if (!Types.ObjectId.isValid(eventId)) throw Errors.notFound('Proctoring event');
  const name = await reviewerName(ctx.reviewerId);
  const event = await ProctoringEvent.findByIdAndUpdate(
    eventId,
    {
      $set: { reviewStatus: input.status },
      $push: { reviewHistory: { status: input.status, reviewerId: ctx.reviewerId, reviewerName: name, note: input.note ?? '', at: new Date() } },
    },
    { returnDocument: 'after' },
  );
  if (!event) throw Errors.notFound('Proctoring event');
  if (input.note) {
    await ReviewNote.create({ sessionId: event.sessionId, authorId: ctx.reviewerId, authorName: name, eventId: event._id, text: input.note });
  }
  await ProctoringSession.updateOne({ sessionId: event.sessionId, reviewStatus: 'pending' }, { $set: { reviewStatus: 'in_review' } });
  await logAccess(ctx, event.sessionId, 'update_event', `${eventId}:${input.status}`);
  return serializeEvent(event);
}

export async function addNote(ctx: Ctx, sessionId: string, input: { text: string; eventId?: string | null }) {
  await loadReviewTarget(sessionId);
  if (input.eventId && !(await ProctoringEvent.exists({ _id: input.eventId, sessionId }))) {
    throw Errors.validation([{ path: 'eventId', message: 'Unknown event for this interview' }]);
  }
  const note = await ReviewNote.create({
    sessionId,
    authorId: ctx.reviewerId,
    authorName: await reviewerName(ctx.reviewerId),
    eventId: input.eventId ?? null,
    text: input.text,
  });
  await logAccess(ctx, sessionId, 'add_note', note._id.toString());
  return { id: note._id.toString(), authorId: ctx.reviewerId, authorName: note.authorName, eventId: input.eventId ?? null, text: note.text, createdAt: note.createdAt };
}

export async function setSessionReview(ctx: Ctx, sessionId: string, status: 'pending' | 'in_review' | 'reviewed') {
  const { proctoring } = await loadReviewTarget(sessionId);
  proctoring.reviewStatus = status;
  proctoring.reviewedBy = status === 'reviewed' ? new Types.ObjectId(ctx.reviewerId) : null;
  proctoring.reviewedAt = status === 'reviewed' ? new Date() : null;
  await proctoring.save();
  await logAccess(ctx, sessionId, 'update_review', status);
  return { reviewStatus: proctoring.reviewStatus, reviewedAt: proctoring.reviewedAt };
}

export async function deleteMedia(ctx: Ctx, sessionId: string) {
  await loadReviewTarget(sessionId);
  await deleteSessionMedia(sessionId, `deleted by admin ${ctx.reviewerId}`);
  await logAccess(ctx, sessionId, 'delete_media');
}

// ---------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------

export function formatOffset(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function csvCell(v: unknown): string {
  const s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
  // Neutralise spreadsheet formula injection, then quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function exportReport(ctx: Ctx, sessionId: string, format: 'json' | 'csv') {
  const detail = await reviewDetail(ctx, sessionId);
  await logAccess(ctx, sessionId, 'export_report', format);
  const segIndex = new Map(detail.segments.map((s) => [s.id, s.index]));
  if (format === 'json') {
    const { accessLog: _omit, ...rest } = detail;
    return {
      contentType: 'application/json',
      body: JSON.stringify({ generatedAt: new Date(), ...rest }, null, 2),
    };
  }
  const header = [
    'started_at', 'ended_at', 'type', 'severity', 'source', 'confidence', 'duration_ms', 'occurrence',
    'recording_segment', 'video_offset', 'review_status', 'last_reviewer', 'last_review_note', 'details',
  ];
  const rows = detail.events.map((e: EventDTO) => {
    const last = e.reviewHistory.at(-1);
    return [
      e.startedAt, e.endedAt, e.type, e.severity, e.source,
      e.confidence == null ? '' : e.confidence.toFixed(3),
      e.durationMs, e.occurrence,
      e.segmentId ? segIndex.get(e.segmentId) : '',
      formatOffset(e.videoOffsetMs), e.reviewStatus, last?.reviewerName ?? '', last?.note ?? '',
      JSON.stringify(e.details),
    ].map(csvCell).join(',');
  });
  const meta = [
    `# Proctoring report: ${detail.candidate?.name ?? ''} <${detail.candidate?.email ?? 'guest'}>`,
    `# Interview: ${detail.session.config.title || detail.session.config.subject} (${detail.session.id}), status ${detail.session.status}`,
    `# Consent accepted: ${detail.proctoring.consent.acceptedAt.toISOString()} (version ${detail.proctoring.consent.version})`,
    `# RED alerts: ${detail.proctoring.counts.red}, WARNINGS: ${detail.proctoring.counts.warning}, review status: ${detail.proctoring.reviewStatus}`,
    `# ${REVIEW_DISCLAIMER}`,
  ];
  return { contentType: 'text/csv; charset=utf-8', body: [...meta, header.join(','), ...rows].join('\r\n') };
}
