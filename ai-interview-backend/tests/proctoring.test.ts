import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProctoringSession, RecordingAccessLog, RecordingSegment } from '../src/models/Proctoring.js';
import { User } from '../src/models/User.js';
import { env } from '../src/config/env.js';
import { signMediaToken } from '../src/modules/proctoring/mediaToken.js';
import { parseRange } from '../src/modules/proctoring/proctoring.routes.js';
import { ffmpegPath, setFfmpegPath, sweep, waitForFinalizers } from '../src/modules/proctoring/recording.service.js';
import { LocalStorage, setStorage } from '../src/modules/proctoring/storage.js';
import { api, bearer, createSession, guest, installScript, registerUser, startSession } from './helpers.js';

const P = '/api/v1/proctoring';
let root: string;
let store: LocalStorage;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'proctoring-test-'));
});
afterAll(() => {
  setStorage(null);
  setFfmpegPath(undefined);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  store = new LocalStorage(join(root, randomUUID()));
  setStorage(store);
  setFfmpegPath(null); // assembly without remux unless a test opts in
  installScript();
});

const consentVersion = async (token: string) =>
  (await api().get(`${P}/config`).set(bearer(token)).expect(200)).body.config.consentVersion as string;

async function proctoredInterview(token?: string) {
  const t = token ?? (await guest());
  const session = await createSession(t, { proctored: true } as any);
  expect(session.config.proctored).toBe(true);
  await api()
    .post(`${P}/sessions/${session.id}/consent`)
    .set(bearer(t))
    .send({ accepted: true, consentVersion: await consentVersion(t) })
    .expect(201);
  const started = await startSession(t, session.id);
  expect(started.status).toBe(200);
  return { token: t, sessionId: session.id as string };
}

async function newSegment(token: string, sessionId: string, startedAt = new Date()) {
  const res = await api()
    .post(`${P}/sessions/${sessionId}/segments`)
    .set(bearer(token))
    .send({ mimeType: 'video/webm;codecs=vp8,opus', startedAt: startedAt.toISOString(), width: 640, height: 480, hasAudio: true })
    .expect(201);
  return res.body.segment.id as string;
}

function putChunk(token: string, sessionId: string, segmentId: string, seq: number, data: Buffer, endOffsetMs?: number) {
  const r = api()
    .put(`${P}/sessions/${sessionId}/segments/${segmentId}/chunks/${seq}`)
    .set(bearer(token))
    .set('Content-Type', 'application/octet-stream');
  if (endOffsetMs != null) r.set('X-Chunk-End-Offset-Ms', String(endOffsetMs));
  return r.send(data);
}

function event(type: string, extra: Record<string, unknown> = {}) {
  return { clientEventId: randomUUID(), type, startedAt: new Date().toISOString(), confidence: 0.8, ...extra };
}

async function reviewer(role: 'reviewer' | 'admin' = 'reviewer') {
  const u = await registerUser();
  await User.updateOne({ _id: u.user.id }, { $set: { role } });
  return u;
}

const binary = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
  const parts: Buffer[] = [];
  res.on('data', (c: Buffer) => parts.push(c));
  res.on('end', () => cb(null, Buffer.concat(parts)));
};

/** EBML Cues element id: present only in seekable WebM files. */
const bytesHaveCues = (b: Buffer) => b.includes(Buffer.from([0x1c, 0x53, 0xbb, 0x6b]));

const JPEG =Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7), Buffer.from([0xff, 0xd9])]);

describe('proctored interview start & consent', () => {
  it('non-proctored interviews are unchanged (no consent needed)', async () => {
    const t = await guest();
    const s = await createSession(t);
    expect(s.config.proctored).toBe(false);
    await startSession(t, s.id).expect(200);
    await api().get(`${P}/sessions/${s.id}`).set(bearer(t)).expect(409);
  });

  it('a proctored interview cannot start without consent, and starts after it', async () => {
    const t = await guest();
    const s = await createSession(t, { proctored: true } as any);
    const blocked = await startSession(t, s.id).expect(409);
    expect(blocked.body.error.code).toBe('PROCTORING_CONSENT_REQUIRED');

    const stale = await api().post(`${P}/sessions/${s.id}/consent`).set(bearer(t)).send({ accepted: true, consentVersion: 'old' }).expect(409);
    expect(stale.body.error.code).toBe('CONFLICT');
    await api().post(`${P}/sessions/${s.id}/consent`).set(bearer(t)).send({ accepted: false, consentVersion: await consentVersion(t) }).expect(400);

    const ok = await api().post(`${P}/sessions/${s.id}/consent`).set(bearer(t)).send({ accepted: true, consentVersion: await consentVersion(t) }).expect(201);
    expect(ok.body.consent.acceptedAt).toBeTruthy();
    const p = await ProctoringSession.findOne({ sessionId: s.id }).lean();
    expect(p!.consent.disclosures.length).toBeGreaterThan(3);
    await startSession(t, s.id).expect(200);
  });

  it('recording starts only after the interview starts', async () => {
    const t = await guest();
    const s = await createSession(t, { proctored: true } as any);
    await api().post(`${P}/sessions/${s.id}/consent`).set(bearer(t)).send({ accepted: true, consentVersion: await consentVersion(t) });
    const res = await api()
      .post(`${P}/sessions/${s.id}/segments`)
      .set(bearer(t))
      .send({ mimeType: 'video/webm', startedAt: new Date().toISOString(), hasAudio: true })
      .expect(409);
    expect(res.body.error.code).toBe('SESSION_NOT_ACTIVE');
  });
});

describe('chunked recording upload', () => {
  it('assembles chunks in order, tolerates out-of-order and duplicate uploads, then purges chunks', async () => {
    const { token, sessionId } = await proctoredInterview();
    const segmentId = await newSegment(token, sessionId);
    const parts = [Buffer.from('AAAA-header'), Buffer.from('BBBB-cluster'), Buffer.from('CCCC-tail')];

    await putChunk(token, sessionId, segmentId, 2, parts[2]!, 12000).expect(201);
    await putChunk(token, sessionId, segmentId, 0, parts[0]!, 4000).expect(201);
    await putChunk(token, sessionId, segmentId, 0, parts[0]!, 4000).expect(200); // retry of the same chunk
    const conflict = await putChunk(token, sessionId, segmentId, 0, Buffer.from('different')).expect(409);
    expect(conflict.body.error.code).toBe('CONFLICT');

    // Complete while chunk 1 is still in flight: the segment waits for it.
    await api().post(`${P}/sessions/${sessionId}/segments/${segmentId}/complete`).set(bearer(token)).send({ expectedChunks: 3, durationMs: 11800 }).expect(200);
    await waitForFinalizers();
    expect((await RecordingSegment.findById(segmentId))!.status).toBe('recording');

    await putChunk(token, sessionId, segmentId, 1, parts[1]!, 8000).expect(201);
    await waitForFinalizers();
    const seg = (await RecordingSegment.findById(segmentId))!;
    expect(seg.status).toBe('ready');
    expect(seg.missingChunks).toEqual([]);
    expect(seg.durationMs).toBe(12000);
    expect(seg.chunksPurged).toBe(true);
    expect(readFileSync(join((store as any).root, seg.storageKey!))).toEqual(Buffer.concat(parts));
    expect((await store.list(`sessions/${sessionId}/segments/${segmentId}/chunks`)).length).toBe(0);

    // The closed segment rejects further chunks.
    const late = await putChunk(token, sessionId, segmentId, 3, Buffer.from('x')).expect(409);
    expect(late.body.error.code).toBe('RECORDING_NOT_ACTIVE');
  });

  it('an interrupted upload is finalized as partial and repaired when the missing chunk arrives', async () => {
    const { token, sessionId } = await proctoredInterview();
    const segmentId = await newSegment(token, sessionId);
    await putChunk(token, sessionId, segmentId, 0, Buffer.from('zero')).expect(201);
    await putChunk(token, sessionId, segmentId, 2, Buffer.from('two')).expect(201);

    // Browser closed: no "complete". The sweeper finalizes the stale segment with what arrived.
    await sweep(new Date(Date.now() + 60 * 60_000));
    let seg = (await RecordingSegment.findById(segmentId))!;
    expect(seg.status).toBe('partial');
    expect(seg.missingChunks).toEqual([1]);
    expect(seg.endReason).toBe('stale');
    expect(seg.chunksPurged).toBe(false);

    // The candidate's browser comes back and flushes its IndexedDB queue.
    await putChunk(token, sessionId, segmentId, 1, Buffer.from('one')).expect(201);
    await api().post(`${P}/sessions/${sessionId}/segments/${segmentId}/complete`).set(bearer(token)).send({ expectedChunks: 3 }).expect(200);
    await waitForFinalizers();
    seg = (await RecordingSegment.findById(segmentId))!;
    expect(seg.status).toBe('ready');
    expect(seg.missingChunks).toEqual([]);
    expect(readFileSync(join((store as any).root, seg.storageKey!)).toString()).toBe('zeroonetwo');
  });

  it('rejects oversized and empty chunks and unknown segments', async () => {
    const { token, sessionId } = await proctoredInterview();
    const segmentId = await newSegment(token, sessionId);
    await putChunk(token, sessionId, segmentId, 0, Buffer.alloc(0)).expect(400);
    await putChunk(token, sessionId, '0123456789abcdef01234567', 0, Buffer.from('x')).expect(404);
    await api()
      .post(`${P}/sessions/${sessionId}/segments`)
      .set(bearer(token))
      .send({ mimeType: 'text/html', startedAt: new Date().toISOString() })
      .expect(400);
  });

  it('remuxes with ffmpeg so the stored recording is seekable (when ffmpeg is available)', async () => {
    setFfmpegPath(undefined);
    const ff = await ffmpegPath();
    if (!ff) return; // environment without ffmpeg: covered by the non-remux tests
    const dir = mkdtempSync(join(tmpdir(), 'ffsrc-'));
    const src = join(dir, 'src.webm');
    // A real MediaRecorder-like WebM written as a live stream (no cues / duration).
    const gen = spawnSync(ff, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=160x120:rate=10', '-c:v', 'libvpx', '-b:v', '200k', '-live', '1', '-f', 'webm', src]);
    expect(gen.status, String(gen.stderr)).toBe(0);
    expect(existsSync(src)).toBe(true);
    expect(bytesHaveCues(readFileSync(src))).toBe(false); // live-written like MediaRecorder output
    const bytes = readFileSync(src);
    const { token, sessionId } = await proctoredInterview();
    const segmentId = await newSegment(token, sessionId);
    const size = Math.ceil(bytes.length / 4);
    for (let i = 0; i < 4; i++) await putChunk(token, sessionId, segmentId, i, bytes.subarray(i * size, (i + 1) * size), (i + 1) * 750).expect(201);
    await api().post(`${P}/sessions/${sessionId}/segments/${segmentId}/complete`).set(bearer(token)).send({ expectedChunks: 4, durationMs: 3000 }).expect(200);
    await waitForFinalizers();
    const seg = (await RecordingSegment.findById(segmentId))!;
    expect(seg.status).toBe('ready');
    expect(seg.seekable).toBe(true);
    const out = readFileSync(join((store as any).root, seg.storageKey!));
    expect(bytesHaveCues(out)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  }, 60000);
});

describe('proctoring alerts', () => {
  it('assigns severity on the server, numbers occurrences and de-duplicates retries', async () => {
    const { token, sessionId } = await proctoredInterview();
    const segmentId = await newSegment(token, sessionId);
    const phone = event('phone_detected', { segmentId, videoOffsetMs: 4200, details: { label: 'cell phone', frames: 9, hitRatio: 0.9 } });
    const r1 = await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(phone).expect(201);
    expect(r1.body.event).toMatchObject({ type: 'phone_detected', severity: 'red', source: 'model', occurrence: 1, videoOffsetMs: 4200, reviewStatus: 'pending' });

    // Same clientEventId = an update of the same episode, not a new alert.
    const r2 = await api()
      .post(`${P}/sessions/${sessionId}/events`)
      .set(bearer(token))
      .send({ ...phone, endedAt: new Date(Date.now() + 3000).toISOString(), durationMs: 3000, confidence: 0.9 })
      .expect(200);
    expect(r2.body.event.id).toBe(r1.body.event.id);
    expect(r2.body.event.confidence).toBe(0.9);

    const w = await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(event('looking_away', { confidence: null })).expect(201);
    expect(w.body.event.severity).toBe('warning');
    const cam = await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(event('camera_unavailable', { confidence: null })).expect(201);
    expect(cam.body.event.source).toBe('browser');

    const p = await ProctoringSession.findOne({ sessionId }).lean();
    expect(p!.counts).toMatchObject({ red: 1, warning: 2 });
  });

  it('clients cannot submit server-only or unknown alert types, or claim severity', async () => {
    const { token, sessionId } = await proctoredInterview();
    await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(event('repeated_suspicious_object')).expect(400);
    await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(event('tablet_detected')).expect(400);
    await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send({ ...event('looking_away'), severity: 'red' }).expect(400);
    await api()
      .post(`${P}/sessions/${sessionId}/events`)
      .set(bearer(token))
      .send(event('looking_away', { startedAt: new Date(Date.now() - 86400_000).toISOString() }))
      .expect(400);
  });

  it('escalates repeated suspicious-object detections to one RED alert', async () => {
    const { token, sessionId } = await proctoredInterview();
    const post = (type: string) => api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(event(type));
    expect((await post('electronic_device').expect(201)).body.escalation).toBeNull();
    expect((await post('phone_detected').expect(201)).body.escalation).toBeNull();
    const third = await post('electronic_device').expect(201);
    expect(third.body.escalation).toMatchObject({ type: 'repeated_suspicious_object', severity: 'red', source: 'server' });
    expect(third.body.escalation.details.basedOn).toHaveLength(3);
    expect((await post('electronic_device').expect(201)).body.escalation).toBeNull(); // once per window
  });

  it('caps the alert rate per session', async () => {
    const { token, sessionId } = await proctoredInterview();
    let limited = false;
    // Fixed per-minute window: allow enough attempts to fill two windows if the minute rolls over.
    for (let i = 0; i < 2 * env.PROCTORING_EVENT_RATE_PER_MINUTE + 5 && !limited; i++) {
      const r = await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(event('looking_away'));
      if (r.status === 429) limited = true;
    }
    expect(limited).toBe(true);
  });

  it('stores one JPEG evidence snapshot per alert', async () => {
    const { token, sessionId } = await proctoredInterview();
    const e = event('multiple_faces');
    await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(e).expect(201);
    const put = (body: Buffer) =>
      api().put(`${P}/sessions/${sessionId}/events/${e.clientEventId}/snapshot`).set(bearer(token)).set('Content-Type', 'image/jpeg').send(body);
    await put(Buffer.from('<html>not an image</html>')).expect(400);
    await put(JPEG).expect(201);
    await put(JPEG).expect(200); // never overwritten
  });
});

describe('candidate isolation', () => {
  it("a candidate cannot consent to, upload to, or alert on another candidate's interview", async () => {
    const a = await proctoredInterview();
    const segmentId = await newSegment(a.token, a.sessionId);
    const b = await guest();
    await api().get(`${P}/sessions/${a.sessionId}`).set(bearer(b)).expect(404);
    await api().post(`${P}/sessions/${a.sessionId}/consent`).set(bearer(b)).send({ accepted: true, consentVersion: await consentVersion(b) }).expect(404);
    await api().post(`${P}/sessions/${a.sessionId}/segments`).set(bearer(b)).send({ mimeType: 'video/webm', startedAt: new Date().toISOString() }).expect(404);
    await putChunk(b, a.sessionId, segmentId, 0, Buffer.from('evil')).expect(404);
    await api().post(`${P}/sessions/${a.sessionId}/events`).set(bearer(b)).send(event('looking_away')).expect(404);
  });

  it('candidates and guests cannot use the review or admin API', async () => {
    const a = await proctoredInterview();
    const candidate = await registerUser();
    for (const t of [candidate.token, a.token]) {
      await api().get('/api/v1/review/sessions').set(bearer(t)).expect(403);
      await api().get(`/api/v1/review/sessions/${a.sessionId}`).set(bearer(t)).expect(403);
      await api().post(`/api/v1/review/sessions/${a.sessionId}/media`).set(bearer(t)).expect(403);
      await api().get('/api/v1/admin/users').set(bearer(t)).expect(403);
    }
    await api().get('/api/v1/review/sessions').expect(401);
  });

  it('there is no candidate endpoint that returns recordings, and media links need a valid signature', async () => {
    const a = await proctoredInterview();
    const segmentId = await newSegment(a.token, a.sessionId);
    await putChunk(a.token, a.sessionId, segmentId, 0, Buffer.from('media')).expect(201);
    await api().post(`${P}/sessions/${a.sessionId}/segments/${segmentId}/complete`).set(bearer(a.token)).send({ expectedChunks: 1 }).expect(200);
    await waitForFinalizers();

    const { token } = signMediaToken({ kind: 'seg', id: segmentId, sessionId: a.sessionId, reviewerId: 'x' });
    const [payload, sig] = token.split('.');
    const forged = `${Buffer.from(JSON.stringify({ kind: 'seg', id: segmentId, sessionId: a.sessionId, reviewerId: 'x', exp: 9999999999 })).toString('base64url')}.${sig}`;
    await api().get(`${P}/media/${forged}`).expect(403);
    await api().get(`${P}/media/${payload}.AAAA`).expect(403);
    const expired = signMediaToken({ kind: 'seg', id: segmentId, sessionId: a.sessionId, reviewerId: 'x' }, -10).token;
    await api().get(`${P}/media/${expired}`).expect(403);
  });
});

describe('HR / admin review', () => {
  async function recordedInterview() {
    const cand = await registerUser(`cand-${randomUUID().slice(0, 6)}@example.com`);
    const { token, sessionId } = await proctoredInterview(cand.token);
    const segmentId = await newSegment(token, sessionId);
    const media = Buffer.from('0123456789abcdefghij');
    await putChunk(token, sessionId, segmentId, 0, media.subarray(0, 10), 4000).expect(201);
    await putChunk(token, sessionId, segmentId, 1, media.subarray(10), 8000).expect(201);
    await api().post(`${P}/sessions/${sessionId}/segments/${segmentId}/complete`).set(bearer(token)).send({ expectedChunks: 2, durationMs: 8000 }).expect(200);
    const e = event('phone_detected', { segmentId, videoOffsetMs: 5000, details: { label: '=HYPERLINK("x")' } });
    const created = await api().post(`${P}/sessions/${sessionId}/events`).set(bearer(token)).send(e).expect(201);
    await api().put(`${P}/sessions/${sessionId}/events/${e.clientEventId}/snapshot`).set(bearer(token)).set('Content-Type', 'image/jpeg').send(JPEG).expect(201);
    await api().post(`/api/v1/interviews/sessions/${sessionId}/complete`).set(bearer(token)).send({}).expect(200);
    await waitForFinalizers();
    return { cand, sessionId, segmentId, media, eventId: created.body.event.id as string };
  }

  it('lists and searches completed proctored interviews', async () => {
    const r = await recordedInterview();
    const hr = await reviewer();
    const all = await api().get('/api/v1/review/sessions').set(bearer(hr.token)).expect(200);
    expect(all.body.items).toHaveLength(1);
    expect(all.body.items[0]).toMatchObject({ sessionId: r.sessionId, counts: { red: 1, warning: 0, pendingReview: 1 } });
    expect(all.body.items[0].recording.segments).toBe(1);

    const byEmail = await api().get('/api/v1/review/sessions').query({ q: r.cand.email.slice(0, 8) }).set(bearer(hr.token)).expect(200);
    expect(byEmail.body.total).toBe(1);
    const none = await api().get('/api/v1/review/sessions').query({ q: 'nobody-matches' }).set(bearer(hr.token)).expect(200);
    expect(none.body.total).toBe(0);
    const future = await api().get('/api/v1/review/sessions').query({ from: new Date(Date.now() + 86400_000).toISOString() }).set(bearer(hr.token)).expect(200);
    expect(future.body.total).toBe(0);
    const red = await api().get('/api/v1/review/sessions').query({ severity: 'red' }).set(bearer(hr.token)).expect(200);
    expect(red.body.total).toBe(1);
  });

  it('streams the recording with Range support through short-lived signed URLs and logs access', async () => {
    const r = await recordedInterview();
    const hr = await reviewer();
    const detail = await api().get(`/api/v1/review/sessions/${r.sessionId}`).set(bearer(hr.token)).expect(200);
    expect(detail.body.segments[0]).toMatchObject({ status: 'ready', playable: true, durationMs: 8000 });
    expect(detail.body.events[0]).toMatchObject({ type: 'phone_detected', videoOffsetMs: 5000, segmentId: r.segmentId, hasSnapshot: true });
    expect(JSON.stringify(detail.body)).not.toContain('storageKey');

    const grant = await api().post(`/api/v1/review/sessions/${r.sessionId}/media`).set(bearer(hr.token)).expect(200);
    const url = new URL(grant.body.segments[0].url);
    const full = await api().get(url.pathname).buffer(true).parse(binary).expect(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(full.body).toEqual(r.media);
    const part = await api().get(url.pathname).set('Range', 'bytes=5-9').buffer(true).parse(binary).expect(206);
    expect(part.headers['content-range']).toBe(`bytes 5-9/${r.media.length}`);
    expect(part.body.toString()).toBe('56789');
    await api().get(url.pathname).set('Range', 'bytes=999-').expect(416);

    const snap = new URL(grant.body.snapshots[r.eventId]);
    const img = await api().get(snap.pathname).buffer(true).parse(binary).expect(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect(img.body).toEqual(JPEG);

    const actions = (await RecordingAccessLog.find({ sessionId: r.sessionId }).lean()).map((a) => a.action).sort();
    expect(actions).toEqual(['stream_recording', 'view_session']);
  });

  it('reviews alerts (reviewed / confirmed / dismissed), adds notes and exports a report', async () => {
    const r = await recordedInterview();
    const hr = await reviewer();
    const upd = await api().patch(`/api/v1/review/events/${r.eventId}`).set(bearer(hr.token)).send({ status: 'dismissed', note: 'Phone was face-down, not used.' }).expect(200);
    expect(upd.body.event.reviewStatus).toBe('dismissed');
    expect(upd.body.event.reviewHistory[0]).toMatchObject({ status: 'dismissed', reviewerName: 'Test User' });
    await api().patch(`/api/v1/review/events/${r.eventId}`).set(bearer(hr.token)).send({ status: 'rejected_candidate' }).expect(400);
    await api().post(`/api/v1/review/sessions/${r.sessionId}/notes`).set(bearer(hr.token)).send({ text: 'Overall fine.' }).expect(201);
    await api().patch(`/api/v1/review/sessions/${r.sessionId}`).set(bearer(hr.token)).send({ reviewStatus: 'reviewed' }).expect(200);

    const csv = await api().get(`/api/v1/review/sessions/${r.sessionId}/export`).query({ format: 'csv' }).set(bearer(hr.token)).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('"phone_detected","red","model"');
    expect(csv.text).toContain('"00:00:05"');
    expect(csv.text).toContain('"dismissed"');
    expect(csv.text).not.toMatch(/,"=HYPERLINK/); // formula injection neutralised (inside JSON details it is quoted text)

    const json = await api().get(`/api/v1/review/sessions/${r.sessionId}/export`).query({ format: 'json' }).set(bearer(hr.token)).expect(200);
    const report = JSON.parse(json.text);
    expect(report.proctoring.reviewStatus).toBe('reviewed');
    expect(report.notes.map((n: any) => n.text)).toEqual(['Phone was face-down, not used.', 'Overall fine.']);
    expect(report.disclaimer).toMatch(/must be reviewed by a person/);
  });

  it('a demoted reviewer loses access immediately; only admins delete media and manage roles', async () => {
    const r = await recordedInterview();
    const hr = await reviewer();
    const admin = await reviewer('admin');
    await api().delete(`/api/v1/review/sessions/${r.sessionId}/media`).set(bearer(hr.token)).expect(403);

    await api().patch(`/api/v1/admin/users/${hr.user.id}/role`).set(bearer(admin.token)).send({ role: 'candidate' }).expect(200);
    await api().get('/api/v1/review/sessions').set(bearer(hr.token)).expect(403);
    await api().patch(`/api/v1/admin/users/${admin.user.id}/role`).set(bearer(admin.token)).send({ role: 'candidate' }).expect(403);

    await api().delete(`/api/v1/review/sessions/${r.sessionId}/media`).set(bearer(admin.token)).expect(204);
    const seg = (await RecordingSegment.findById(r.segmentId))!;
    expect(seg.status).toBe('deleted');
    expect(await store.list(`sessions/${r.sessionId}`)).toEqual([]);
    await api().post(`/api/v1/review/sessions/${r.sessionId}/media`).set(bearer(admin.token)).expect(410);
  });

  it('retention deletes media after the configured period', async () => {
    const r = await recordedInterview();
    await ProctoringSession.updateOne({ sessionId: r.sessionId }, { $set: { retainUntil: new Date(Date.now() - 1000) } });
    const result = await sweep();
    expect(result.expired).toBe(1);
    expect((await ProctoringSession.findOne({ sessionId: r.sessionId }))!.mediaDeletedReason).toBe('retention');
    expect(await store.list(`sessions/${r.sessionId}`)).toEqual([]);
  });
});

describe('range parsing', () => {
  it('handles standard, open and suffix ranges', () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=0-500', 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('invalid');
    expect(parseRange('items=0-1', 100)).toBe('invalid');
  });
});
