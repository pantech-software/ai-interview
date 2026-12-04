/**
 * Consent, recording segments, chunk uploads, assembly and retention.
 *
 * Upload model: the browser's MediaRecorder emits a chunk every few seconds. Each chunk is kept in
 * the browser's IndexedDB until this API acknowledges it, and is uploaded with
 * PUT .../segments/:segmentId/chunks/:seq (idempotent: same seq + same bytes = no-op). Chunks are
 * stored as separate objects; when the client completes the segment (or it goes stale because the
 * browser closed) they are concatenated in order and, when ffmpeg is available, remuxed so the
 * file carries a duration and cues and can be seeked in the reviewer's player.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { kv } from '../../lib/kv.js';
import { logger } from '../../lib/logger.js';
import { InterviewSession, type InterviewSessionDoc } from '../../models/InterviewSession.js';
import {
  ProctoringEvent,
  ProctoringSession,
  RecordingChunk,
  RecordingSegment,
  type ProctoringSessionDoc,
  type RecordingSegmentDoc,
} from '../../models/Proctoring.js';
import { loadOwnedSession } from '../engine/orchestrator.js';
import { keys, storage } from './storage.js';

// ---------------------------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------------------------

/** Shown to the candidate before monitoring; the accepted list + version is stored with the consent. */
export const CONSENT_DISCLOSURES = [
  'Your webcam video and microphone audio are recorded for the whole interview.',
  'The recording is uploaded in small pieces while you interview and stored privately. It is not public.',
  'Your browser analyses the webcam locally with computer-vision models (MediaPipe face detection, head-pose landmarks and COCO object detection) to flag: no face, more than one face or person, looking away for a long time, and a mobile phone, laptop or screen in view. The camera image itself is not sent anywhere for this analysis.',
  'When an alert is raised, one still image (keyframe) from your webcam is saved as evidence together with the alert time.',
  'No facial recognition or identity matching is performed, and no judgement is made about honesty, emotion or character from your appearance.',
  'Alerts are only indicators. They never reject or end your interview automatically: every alert is reviewed by a person.',
  'Only authorised reviewers (HR / administrators) can view the recording, and every access is logged.',
] as const;

export function proctoringConfig() {
  return {
    mode: env.PROCTORING_MODE,
    consentVersion: env.PROCTORING_CONSENT_VERSION,
    retentionDays: env.RECORDING_RETENTION_DAYS || null,
    disclosures: [
      ...CONSENT_DISCLOSURES,
      env.RECORDING_RETENTION_DAYS
        ? `Recordings and evidence images are deleted automatically ${env.RECORDING_RETENTION_DAYS} days after the interview.`
        : 'Recordings and evidence images are kept until an administrator deletes them.',
    ],
  };
}

/** Resolves whether a NEW session is proctored, applying PROCTORING_MODE. */
export function resolveProctored(requested: boolean | undefined): boolean {
  if (env.PROCTORING_MODE === 'off') return false;
  if (env.PROCTORING_MODE === 'required') return true;
  return requested ?? false;
}

export async function loadProctoredSession(userId: string, sessionId: string): Promise<InterviewSessionDoc> {
  const session = await loadOwnedSession(userId, sessionId);
  if (!session.config.proctored) throw new AppError(409, 'PROCTORING_DISABLED', 'This interview is not proctored');
  return session;
}

export async function giveConsent(
  userId: string,
  sessionId: string,
  input: { consentVersion: string },
  meta: { ip?: string; userAgent?: string },
): Promise<ProctoringSessionDoc> {
  const session = await loadProctoredSession(userId, sessionId);
  if (input.consentVersion !== env.PROCTORING_CONSENT_VERSION) {
    throw Errors.conflict('CONFLICT', 'The consent text has changed. Reload the page and review it again.');
  }
  if (!['created', 'in_progress'].includes(session.status)) {
    throw Errors.conflict('SESSION_NOT_ACTIVE', 'This interview is no longer active');
  }
  const cfg = proctoringConfig();
  const now = new Date();
  try {
    return await ProctoringSession.findOneAndUpdate(
      { sessionId: session._id },
      {
        $setOnInsert: {
          sessionId: session._id,
          userId: session.userId,
          consent: {
            acceptedAt: now,
            version: input.consentVersion,
            disclosures: cfg.disclosures,
            ip: meta.ip ?? null,
            userAgent: meta.userAgent?.slice(0, 400) ?? null,
          },
          retainUntil: env.RECORDING_RETENTION_DAYS ? new Date(now.getTime() + env.RECORDING_RETENTION_DAYS * 86400_000) : null,
        },
      },
      { upsert: true, returnDocument: 'after' },
    ).orFail();
  } catch (err) {
    // Concurrent double-submit: the other request created it.
    if ((err as { code?: number }).code === 11000) return ProctoringSession.findOne({ sessionId: session._id }).orFail();
    throw err;
  }
}

export async function hasConsent(sessionId: string | Types.ObjectId): Promise<boolean> {
  return !!(await ProctoringSession.exists({ sessionId }));
}

export async function reportClient(userId: string, sessionId: string, client: { faceModel?: string; objectModel?: string }, userAgent?: string) {
  const session = await loadProctoredSession(userId, sessionId);
  await ProctoringSession.updateOne(
    { sessionId: session._id },
    { $set: { client: { faceModel: client.faceModel?.slice(0, 200), objectModel: client.objectModel?.slice(0, 200), userAgent: userAgent?.slice(0, 400), reportedAt: new Date() } } },
  );
}

async function requireProctoring(session: InterviewSessionDoc): Promise<ProctoringSessionDoc> {
  const p = await ProctoringSession.findOne({ sessionId: session._id });
  if (!p) throw new AppError(409, 'PROCTORING_CONSENT_REQUIRED', 'Consent to monitoring and recording is required first');
  if (p.mediaDeletedAt) throw new AppError(409, 'RECORDING_NOT_ACTIVE', 'Recording data for this interview was deleted');
  return p;
}

export async function candidateStatus(userId: string, sessionId: string) {
  const session = await loadProctoredSession(userId, sessionId);
  const p = await ProctoringSession.findOne({ sessionId: session._id });
  const segments = await RecordingSegment.find({ sessionId: session._id }).sort({ index: 1 });
  return {
    proctored: true,
    consent: p ? { acceptedAt: p.consent.acceptedAt, version: p.consent.version } : null,
    counts: p ? { red: p.counts?.red ?? 0, warning: p.counts?.warning ?? 0 } : { red: 0, warning: 0 },
    segments: segments.map((s) => ({
      id: s._id.toString(),
      index: s.index,
      status: s.status,
      receivedChunks: s.receivedChunks,
      expectedChunks: s.expectedChunks,
      missingChunks: s.missingChunks,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Segments & chunks
// ---------------------------------------------------------------------------------------------

const MAX_SEGMENTS_PER_SESSION = 60;
const MIME_RE = /^(video|audio)\/(webm|mp4)(;[\w=,.\s"-]*)?$/i;

export function isAllowedMime(m: string) {
  return m.length <= 120 && MIME_RE.test(m);
}

export async function createSegment(
  userId: string,
  sessionId: string,
  input: { mimeType: string; startedAt: Date; width?: number | null; height?: number | null; hasAudio: boolean },
): Promise<RecordingSegmentDoc> {
  const session = await loadProctoredSession(userId, sessionId);
  await requireProctoring(session);
  if (session.status !== 'in_progress') throw Errors.conflict('SESSION_NOT_ACTIVE', 'Recording starts once the interview is in progress');
  if (!isAllowedMime(input.mimeType)) throw Errors.validation([{ path: 'mimeType', message: 'Unsupported recording format' }]);

  for (let attempt = 0; attempt < 4; attempt++) {
    const count = await RecordingSegment.countDocuments({ sessionId: session._id });
    if (count >= MAX_SEGMENTS_PER_SESSION) throw Errors.conflict('CONFLICT', 'Too many recording segments for this interview');
    try {
      return await RecordingSegment.create({
        sessionId: session._id,
        userId: session.userId,
        index: count,
        mimeType: input.mimeType,
        startedAt: input.startedAt,
        width: input.width ?? null,
        height: input.height ?? null,
        hasAudio: input.hasAudio,
      });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err; // index race: retry with the next index
    }
  }
  throw Errors.conflict('SESSION_BUSY', 'Could not allocate a recording segment, retry', undefined, true);
}

async function loadOwnedSegment(userId: string, sessionId: string, segmentId: string) {
  const session = await loadProctoredSession(userId, sessionId);
  if (!Types.ObjectId.isValid(segmentId)) throw Errors.notFound('Recording segment');
  const seg = await RecordingSegment.findOne({ _id: segmentId, sessionId: session._id });
  if (!seg) throw Errors.notFound('Recording segment');
  return { session, seg };
}

export async function storeChunk(
  userId: string,
  sessionId: string,
  segmentId: string,
  seq: number,
  data: Buffer,
  endOffsetMs: number | null,
): Promise<{ duplicate: boolean }> {
  const { session, seg } = await loadOwnedSegment(userId, sessionId, segmentId);
  if (!data.length) throw Errors.validation([{ path: 'body', message: 'Empty chunk' }]);
  const sha256 = createHash('sha256').update(data).digest('hex');

  const existing = await RecordingChunk.findOne({ segmentId: seg._id, seq }).lean();
  if (existing) {
    if (existing.sha256 === sha256) return { duplicate: true };
    throw Errors.conflict('CONFLICT', `Chunk ${seq} was already uploaded with different content`);
  }
  if (seg.status === 'deleted' || seg.chunksPurged) {
    throw new AppError(409, 'RECORDING_NOT_ACTIVE', 'This recording segment is closed');
  }
  if (seg.status === 'finalizing') {
    throw new AppError(409, 'RECORDING_NOT_ACTIVE', 'The segment is being assembled; retry shortly', undefined, true);
  }

  const key = keys.chunk(session._id.toString(), seg._id.toString(), seq);
  await storage().put(key, data, 'application/octet-stream');
  try {
    await RecordingChunk.create({ segmentId: seg._id, sessionId: session._id, seq, size: data.length, sha256, storageKey: key, endOffsetMs });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      const other = await RecordingChunk.findOne({ segmentId: seg._id, seq }).lean();
      if (other?.sha256 === sha256) return { duplicate: true };
      throw Errors.conflict('CONFLICT', `Chunk ${seq} was already uploaded with different content`);
    }
    throw err;
  }

  const updated = await RecordingSegment.findOneAndUpdate(
    { _id: seg._id },
    {
      $inc: { receivedChunks: 1, receivedBytes: data.length },
      $max: { maxChunkEndOffsetMs: endOffsetMs ?? 0 },
      $set: { lastChunkAt: new Date() },
      $pull: { missingChunks: seq },
    },
    { returnDocument: 'after' },
  );
  if (updated && shouldFinalize(updated)) scheduleFinalize(updated._id.toString(), null);
  return { duplicate: false };
}

/** A segment is assembled once the client confirmed the count and all chunks arrived, or when a late chunk lands on an already-assembled one. */
function shouldFinalize(seg: RecordingSegmentDoc): boolean {
  if (seg.status === 'recording') return seg.expectedChunks != null && seg.receivedChunks >= seg.expectedChunks;
  return seg.status === 'partial' || seg.status === 'failed' || seg.status === 'ready';
}

export async function completeSegment(
  userId: string,
  sessionId: string,
  segmentId: string,
  input: { expectedChunks: number; durationMs?: number | null; endedAt?: Date | null; reason?: string | null },
) {
  const { seg } = await loadOwnedSegment(userId, sessionId, segmentId);
  const updated = await RecordingSegment.findOneAndUpdate(
    { _id: seg._id },
    {
      $set: {
        expectedChunks: input.expectedChunks,
        endedAt: input.endedAt ?? new Date(),
        endReason: input.reason ?? seg.endReason ?? 'completed',
      },
      $max: { durationMs: input.durationMs ?? 0 },
    },
    { returnDocument: 'after' },
  ).orFail();
  if (updated.receivedChunks >= input.expectedChunks || updated.status !== 'recording') {
    scheduleFinalize(updated._id.toString(), null);
  }
  return serializeSegmentForCandidate(updated);
}

export function serializeSegmentForCandidate(s: RecordingSegmentDoc) {
  return {
    id: s._id.toString(),
    index: s.index,
    status: s.status,
    receivedChunks: s.receivedChunks,
    expectedChunks: s.expectedChunks,
  };
}

// ---------------------------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------------------------

const inFlight = new Set<Promise<unknown>>();

function scheduleFinalize(segmentId: string, reason: string | null) {
  const p = finalizeSegment(segmentId, reason)
    .catch((err) => logger.error({ err, segmentId }, 'recording finalize failed'))
    .finally(() => inFlight.delete(p));
  inFlight.add(p);
}

/** Tests and graceful shutdown. */
export async function waitForFinalizers() {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

let ffmpegResolved: string | null | undefined;
export async function ffmpegPath(): Promise<string | null> {
  if (ffmpegResolved !== undefined) return ffmpegResolved;
  const candidates: string[] = [];
  if (env.FFMPEG_PATH) candidates.push(env.FFMPEG_PATH);
  try {
    const mod = (await import('ffmpeg-static')) as unknown as { default?: string | null };
    if (mod.default && existsSync(mod.default)) candidates.push(mod.default);
  } catch {
    /* optional dependency not installed */
  }
  candidates.push('ffmpeg');
  for (const c of candidates) {
    if (await runProcess(c, ['-version'], 10_000).then((r) => r.code === 0, () => false)) {
      ffmpegResolved = c;
      return c;
    }
  }
  ffmpegResolved = null;
  logger.warn('ffmpeg not found: recordings are stored as recorded (playback works, seeking may be limited). Set FFMPEG_PATH or install ffmpeg-static.');
  return null;
}

/** Test hook. */
export function setFfmpegPath(p: string | null | undefined) {
  ffmpegResolved = p;
}

function runProcess(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolveP, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString();
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveP({ code, stderr });
    });
  });
}

export function extensionFor(mime: string) {
  return /mp4/i.test(mime) ? 'mp4' : 'webm';
}

const FINALIZE_LEASE_MS = 10 * 60_000;

export async function finalizeSegment(segmentId: string, reason: string | null): Promise<RecordingSegmentDoc | null> {
  const now = new Date();
  const seg = await RecordingSegment.findOneAndUpdate(
    {
      _id: segmentId,
      chunksPurged: false,
      $or: [
        { status: { $in: ['recording', 'partial', 'failed', 'ready'] } },
        { status: 'finalizing', finalizingAt: { $lt: new Date(now.getTime() - FINALIZE_LEASE_MS) } },
      ],
    },
    {
      $set: { status: 'finalizing', finalizingAt: now, ...(reason ? { endReason: reason } : {}) },
      $inc: { finalizeAttempts: 1 },
    },
    { returnDocument: 'after' },
  );
  if (!seg) return RecordingSegment.findById(segmentId);

  const sessionId = seg.sessionId.toString();
  const sid = seg._id.toString();
  const tmp = await mkdtemp(join(tmpdir(), 'rec-'));
  try {
    const chunks = await RecordingChunk.find({ segmentId: seg._id }).sort({ seq: 1 }).lean();
    if (!chunks.length) {
      seg.set({ status: 'failed', finalizeError: 'No media was received for this segment', finalizingAt: null });
      await seg.save();
      return seg;
    }
    const lastSeq = Math.max(chunks.at(-1)!.seq, (seg.expectedChunks ?? 0) - 1);
    const have = new Set(chunks.map((c) => c.seq));
    const missing: number[] = [];
    for (let i = 0; i <= lastSeq; i++) if (!have.has(i)) missing.push(i);

    const ext = extensionFor(seg.mimeType);
    const raw = join(tmp, `raw.${ext}`);
    // One generator feeding one pipeline: no per-chunk listeners on the output stream.
    await pipeline(async function* () {
      for (const c of chunks) {
        for await (const buf of await storage().get(c.storageKey)) yield buf as Buffer;
      }
    }, createWriteStream(raw));

    let file = raw;
    let seekable = false;
    const ff = await ffmpegPath();
    if (ff) {
      const remuxed = join(tmp, `out.${ext}`);
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-fflags', '+genpts', '-i', raw, '-c', 'copy'];
      if (ext === 'mp4') args.push('-movflags', '+faststart');
      args.push(remuxed);
      try {
        const r = await runProcess(ff, args, 15 * 60_000);
        if (r.code === 0 && existsSync(remuxed) && (await stat(remuxed)).size > 0) {
          file = remuxed;
          seekable = true;
        } else {
          logger.warn({ segmentId: sid, stderr: r.stderr.slice(0, 500) }, 'ffmpeg remux failed; storing the recording as recorded');
        }
      } catch (err) {
        logger.warn({ err, segmentId: sid }, 'ffmpeg could not run; storing the recording as recorded');
      }
    }

    const key = keys.segment(sessionId, sid, ext);
    await storage().putFile(key, file, seg.mimeType.split(';')[0]!);
    const bytes = (await stat(file)).size;
    // Purge the chunk objects only when the assembly is complete AND the client confirmed the count.
    const complete = missing.length === 0 && seg.expectedChunks != null && chunks.length >= seg.expectedChunks;

    const fresh = await RecordingSegment.findOneAndUpdate(
      { _id: seg._id, status: 'finalizing' },
      {
        $set: {
          status: missing.length ? 'partial' : 'ready',
          storageDriver: storage().driver,
          storageKey: key,
          bytes,
          seekable,
          missingChunks: missing,
          finalizedAt: new Date(),
          finalizingAt: null,
          finalizeError: null,
          durationMs: Math.max(seg.durationMs ?? 0, seg.maxChunkEndOffsetMs ?? 0),
          chunksPurged: complete,
        },
      },
      { returnDocument: 'after' },
    );
    if (complete) {
      await storage().deletePrefix(keys.chunkPrefix(sessionId, sid));
      await RecordingChunk.deleteMany({ segmentId: seg._id });
    }
    logger.info({ segmentId: sid, chunks: chunks.length, missing: missing.length, bytes, seekable }, 'recording segment assembled');
    // A chunk may have arrived while we were assembling: assemble again to include it.
    if (fresh && !complete && (await RecordingChunk.countDocuments({ segmentId: seg._id })) > chunks.length) {
      scheduleFinalize(sid, null);
    }
    return fresh;
  } catch (err) {
    await RecordingSegment.updateOne(
      { _id: seg._id, status: 'finalizing' },
      { $set: { status: 'failed', finalizingAt: null, finalizeError: (err as Error).message?.slice(0, 500) ?? 'error' } },
    );
    throw err;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Deletion & sweeper
// ---------------------------------------------------------------------------------------------

/** Deletes every recording and snapshot of a session from storage. Event metadata is kept. */
export async function deleteSessionMedia(sessionId: string | Types.ObjectId, reason: string) {
  const sid = sessionId.toString();
  await storage().deletePrefix(keys.sessionPrefix(sid));
  await RecordingChunk.deleteMany({ sessionId: sid });
  await RecordingSegment.updateMany(
    { sessionId: sid },
    { $set: { status: 'deleted', storageKey: null, bytes: 0, chunksPurged: true, missingChunks: [] } },
  );
  await ProctoringEvent.updateMany({ sessionId: sid }, { $set: { snapshot: null } });
  await ProctoringSession.updateOne({ sessionId: sid }, { $set: { mediaDeletedAt: new Date(), mediaDeletedReason: reason } });
  logger.info({ sessionId: sid, reason }, 'proctoring media deleted');
}

export async function sweep(now = new Date()) {
  const staleBefore = new Date(now.getTime() - env.RECORDING_STALE_SEGMENT_MINUTES * 60_000);
  const stale = await RecordingSegment.find({
    status: 'recording',
    $or: [{ lastChunkAt: { $lt: staleBefore } }, { lastChunkAt: null, serverStartedAt: { $lt: staleBefore } }],
  })
    .select('_id')
    .limit(50)
    .lean();
  const stuck = await RecordingSegment.find({
    $or: [
      { status: 'finalizing', finalizingAt: { $lt: new Date(now.getTime() - FINALIZE_LEASE_MS) } },
      { status: 'failed', chunksPurged: false, finalizeAttempts: { $lt: 3 }, updatedAt: { $lt: new Date(now.getTime() - 60_000) } },
    ],
  })
    .select('_id')
    .limit(20)
    .lean();
  for (const s of stale) await finalizeSegment(s._id.toString(), 'stale').catch((err) => logger.error({ err }, 'stale finalize failed'));
  for (const s of stuck) await finalizeSegment(s._id.toString(), null).catch((err) => logger.error({ err }, 'retry finalize failed'));

  const expired = await ProctoringSession.find({ retainUntil: { $lte: now }, mediaDeletedAt: null }).select('sessionId').limit(50).lean();
  for (const p of expired) await deleteSessionMedia(p.sessionId, 'retention').catch((err) => logger.error({ err }, 'retention delete failed'));
  return { stale: stale.length, retried: stuck.length, expired: expired.length };
}

export function startSweeper(): () => void {
  if (!env.PROCTORING_SWEEP_INTERVAL_SECONDS || env.PROCTORING_MODE === 'off') return () => undefined;
  const interval = env.PROCTORING_SWEEP_INTERVAL_SECONDS;
  const timer = setInterval(() => {
    void (async () => {
      // One instance sweeps per interval.
      if (!(await kv().setNX('proctoring:sweep', String(process.pid), Math.max(5, interval - 1)).catch(() => false))) return;
      await sweep();
    })().catch((err) => logger.error({ err }, 'proctoring sweep failed'));
  }, interval * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

export { InterviewSession };
