/**
 * Proctoring alerts. The browser reports episodes it observed (a model detection sustained past
 * its threshold, or a browser camera event); the server assigns severity from the type, numbers
 * occurrences, de-duplicates retries by clientEventId, caps the rate, and escalates repeated
 * suspicious-object detections to a RED alert. Nothing here creates an alert without a report.
 */
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { kv } from '../../lib/kv.js';
import {
  EVENT_SEVERITY,
  EVENT_SOURCE,
  ProctoringEvent,
  ProctoringSession,
  RecordingSegment,
  SUSPICIOUS_OBJECT_TYPES,
  type ProctoringEventDoc,
  type ProctoringEventType,
} from '../../models/Proctoring.js';
import { loadProctoredSession } from './recording.service.js';
import { keys, storage } from './storage.js';

/** Alerts may still arrive (flushed from the browser's queue) this long after the interview ends. */
const LATE_EVENT_GRACE_MS = 30 * 60_000;
export const REPEAT_WINDOW_MS = 10 * 60_000;
export const REPEAT_THRESHOLD = 3;

export interface EventInput {
  clientEventId: string;
  type: Exclude<ProctoringEventType, 'repeated_suspicious_object'>;
  startedAt: Date;
  endedAt?: Date | null;
  durationMs?: number | null;
  confidence?: number | null;
  details?: Record<string, unknown>;
  segmentId?: string | null;
  videoOffsetMs?: number | null;
}

export function serializeEvent(e: ProctoringEventDoc) {
  return {
    id: e._id.toString(),
    clientEventId: e.clientEventId,
    type: e.type,
    severity: e.severity,
    source: e.source,
    startedAt: e.startedAt,
    endedAt: e.endedAt ?? null,
    durationMs: e.durationMs ?? null,
    confidence: e.confidence ?? null,
    occurrence: e.occurrence,
    details: e.details ?? {},
    segmentId: e.segmentId?.toString() ?? null,
    videoOffsetMs: e.videoOffsetMs ?? null,
    hasSnapshot: !!e.snapshot?.storageKey,
    reviewStatus: e.reviewStatus,
    reviewHistory: (e.reviewHistory ?? []).map((h) => ({
      status: h.status,
      reviewerId: h.reviewerId.toString(),
      reviewerName: h.reviewerName,
      note: h.note,
      at: h.at,
    })),
  };
}
export type EventDTO = ReturnType<typeof serializeEvent>;

/** Only plain JSON scalars/arrays/objects, bounded in size. */
function sanitizeDetails(d: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!d) return {};
  const json = JSON.stringify(d);
  if (json.length > 4000) throw Errors.validation([{ path: 'details', message: 'Too large' }]);
  return JSON.parse(json) as Record<string, unknown>;
}

export async function recordEvent(userId: string, sessionId: string, input: EventInput) {
  const session = await loadProctoredSession(userId, sessionId);
  const proctoring = await ProctoringSession.findOne({ sessionId: session._id });
  if (!proctoring) throw new AppError(409, 'PROCTORING_CONSENT_REQUIRED', 'Consent to monitoring is required first');

  const active =
    session.status === 'in_progress' ||
    (['completed', 'ended_early'].includes(session.status) &&
      session.completedAt &&
      Date.now() - session.completedAt.getTime() < LATE_EVENT_GRACE_MS);
  if (!active) throw Errors.conflict('SESSION_NOT_ACTIVE', 'This interview is not being monitored');

  const now = Date.now();
  const earliest = (session.startedAt ?? proctoring.consent.acceptedAt).getTime() - 60_000;
  if (input.startedAt.getTime() < earliest || input.startedAt.getTime() > now + 60_000) {
    throw Errors.validation([{ path: 'startedAt', message: 'Outside the interview window' }]);
  }
  if (input.endedAt && input.endedAt < input.startedAt) {
    throw Errors.validation([{ path: 'endedAt', message: 'Before startedAt' }]);
  }

  let segmentId: Types.ObjectId | null = null;
  if (input.segmentId) {
    const seg = Types.ObjectId.isValid(input.segmentId)
      ? await RecordingSegment.exists({ _id: input.segmentId, sessionId: session._id })
      : null;
    if (!seg) throw Errors.validation([{ path: 'segmentId', message: 'Unknown recording segment' }]);
    segmentId = new Types.ObjectId(input.segmentId);
  }

  // Retry / episode update: same clientEventId updates the end of the episode only.
  const existing = await ProctoringEvent.findOne({ sessionId: session._id, clientEventId: input.clientEventId });
  if (existing) {
    if (existing.type !== input.type) throw Errors.conflict('CONFLICT', 'clientEventId already used for another event type');
    if (input.endedAt) existing.endedAt = input.endedAt;
    if (input.durationMs != null) existing.durationMs = Math.max(existing.durationMs ?? 0, input.durationMs);
    if (input.confidence != null) existing.confidence = Math.max(existing.confidence ?? 0, input.confidence);
    if (input.details) existing.details = { ...(existing.details ?? {}), ...sanitizeDetails(input.details) };
    existing.markModified('details');
    await existing.save();
    return { event: existing, escalation: null, created: false };
  }

  // Spam guard: a bounded number of NEW alerts per session per minute.
  const bucket = Math.floor(now / 60_000);
  const { value } = await kv().incr(`pe:${session._id.toString()}:${bucket}`, 120);
  if (value > env.PROCTORING_EVENT_RATE_PER_MINUTE) throw Errors.rateLimited(60 - Math.floor((now / 1000) % 60));

  const severity = EVENT_SEVERITY[input.type];
  let event: ProctoringEventDoc;
  try {
    const occurrence = (await ProctoringEvent.countDocuments({ sessionId: session._id, type: input.type })) + 1;
    event = await ProctoringEvent.create({
      sessionId: session._id,
      userId: session.userId,
      clientEventId: input.clientEventId,
      type: input.type,
      severity,
      source: EVENT_SOURCE[input.type],
      startedAt: input.startedAt,
      endedAt: input.endedAt ?? null,
      durationMs: input.durationMs ?? null,
      confidence: input.confidence ?? null,
      occurrence,
      details: sanitizeDetails(input.details),
      segmentId,
      videoOffsetMs: input.videoOffsetMs ?? null,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      const other = await ProctoringEvent.findOne({ sessionId: session._id, clientEventId: input.clientEventId }).orFail();
      return { event: other, escalation: null, created: false };
    }
    throw err;
  }
  await ProctoringSession.updateOne({ _id: proctoring._id }, { $inc: { [`counts.${severity}`]: 1 } });

  const escalation = SUSPICIOUS_OBJECT_TYPES.includes(input.type) ? await maybeEscalate(event) : null;
  return { event, escalation, created: true };
}

/** 3+ suspicious-object alerts within 10 minutes → one RED "repeated" alert per window. */
async function maybeEscalate(trigger: ProctoringEventDoc): Promise<ProctoringEventDoc | null> {
  const since = new Date(trigger.startedAt.getTime() - REPEAT_WINDOW_MS);
  const recent = await ProctoringEvent.find({
    sessionId: trigger.sessionId,
    type: { $in: SUSPICIOUS_OBJECT_TYPES },
    startedAt: { $gte: since, $lte: trigger.startedAt },
  })
    .sort({ startedAt: 1 })
    .select('_id type startedAt confidence')
    .lean();
  if (recent.length < REPEAT_THRESHOLD) return null;
  const already = await ProctoringEvent.exists({
    sessionId: trigger.sessionId,
    type: 'repeated_suspicious_object',
    startedAt: { $gte: since },
  });
  if (already) return null;
  try {
    const occurrence = (await ProctoringEvent.countDocuments({ sessionId: trigger.sessionId, type: 'repeated_suspicious_object' })) + 1;
    const e = await ProctoringEvent.create({
      sessionId: trigger.sessionId,
      userId: trigger.userId,
      clientEventId: `server-repeat-${trigger._id.toString()}`,
      type: 'repeated_suspicious_object',
      severity: 'red',
      source: 'server',
      startedAt: trigger.startedAt,
      confidence: Math.max(...recent.map((r) => r.confidence ?? 0)) || null,
      occurrence,
      details: {
        windowMinutes: REPEAT_WINDOW_MS / 60_000,
        basedOn: recent.map((r) => ({ id: r._id.toString(), type: r.type, startedAt: r.startedAt })),
      },
      segmentId: trigger.segmentId,
      videoOffsetMs: trigger.videoOffsetMs,
    });
    await ProctoringSession.updateOne({ sessionId: trigger.sessionId }, { $inc: { 'counts.red': 1 } });
    return e;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return null;
    throw err;
  }
}

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export async function storeSnapshot(userId: string, sessionId: string, clientEventId: string, data: Buffer, capturedAt: Date) {
  const session = await loadProctoredSession(userId, sessionId);
  const event = await ProctoringEvent.findOne({ sessionId: session._id, clientEventId });
  if (!event) throw Errors.notFound('Proctoring event');
  if (event.snapshot?.storageKey) return { duplicate: true }; // evidence is never overwritten
  if (data.length < 4 || !data.subarray(0, 3).equals(JPEG_MAGIC)) {
    throw Errors.validation([{ path: 'body', message: 'Snapshot must be a JPEG image' }]);
  }
  const proctoring = await ProctoringSession.findOne({ sessionId: session._id });
  if (proctoring?.mediaDeletedAt) throw new AppError(409, 'RECORDING_NOT_ACTIVE', 'Recording data for this interview was deleted');
  const key = keys.snapshot(session._id.toString(), event._id.toString());
  await storage().put(key, data, 'image/jpeg');
  await ProctoringEvent.updateOne(
    { _id: event._id, snapshot: null },
    { $set: { snapshot: { storageKey: key, contentType: 'image/jpeg', bytes: data.length, capturedAt } } },
  );
  return { duplicate: false };
}
