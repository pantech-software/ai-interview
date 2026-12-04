import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../apiClient";
import { classifyError } from "./api";
import { headPoseFromMatrix, rotationMatrix } from "./headPose";
import { layoutTimeline, locateEvent, toPlayable } from "./timeline";
import type { RecordingSegment } from "./types";
import { MemoryJobStore, UploadQueue, type Job, type Sender } from "./uploadQueue";

describe("head pose from the facial transformation matrix", () => {
  it.each([
    { yaw: 0, pitch: 0, roll: 0 },
    { yaw: 40, pitch: 0, roll: 0 },
    { yaw: -30, pitch: 15, roll: 5 },
    { yaw: 10, pitch: -25, roll: -8 },
  ])("recovers yaw/pitch/roll %o", (pose) => {
    const p = headPoseFromMatrix(rotationMatrix(pose))!;
    expect(p.yaw).toBeCloseTo(pose.yaw, 5);
    expect(p.pitch).toBeCloseTo(pose.pitch, 5);
    expect(p.roll).toBeCloseTo(pose.roll, 5);
  });
  it("rejects malformed matrices", () => {
    expect(headPoseFromMatrix([1, 2, 3])).toBeNull();
  });
});

const seg = (id: string, index: number, startedAt: string, durationMs: number, playable = true): RecordingSegment => ({
  id, index, startedAt, durationMs, playable,
  mimeType: "video/webm", endedAt: null, status: "ready", endReason: null, bytes: 1, seekable: true,
  missingChunks: [], receivedChunks: 1, expectedChunks: 1, width: null, height: null,
});

describe("alert ↔ video synchronisation", () => {
  const segs = toPlayable([
    seg("b", 1, "2026-12-01T10:05:00.000Z", 60_000),
    seg("a", 0, "2026-12-01T10:00:00.000Z", 240_000),
    seg("x", 2, "2026-12-01T10:07:00.000Z", 1000, false),
  ]);

  it("orders playable segments by start time and skips unplayable ones", () => {
    expect(segs.map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("uses the recorded segment + monotonic offset when present", () => {
    expect(locateEvent({ segmentId: "b", videoOffsetMs: 12_345, startedAt: "2026-12-01T10:05:12.000Z" }, segs)).toEqual({ segmentId: "b", offsetMs: 12_345, exact: true });
  });

  it("falls back to wall-clock placement", () => {
    expect(locateEvent({ segmentId: null, videoOffsetMs: null, startedAt: "2026-12-01T10:01:30.000Z" }, segs)).toEqual({ segmentId: "a", offsetMs: 90_000, exact: true });
  });

  it("an alert while nothing was recording jumps to the nearest recorded moment", () => {
    expect(locateEvent({ segmentId: null, videoOffsetMs: null, startedAt: "2026-12-01T10:04:30.000Z" }, segs)).toEqual({ segmentId: "a", offsetMs: 240_000, exact: false });
  });

  it("lays out segments and markers on one timeline", () => {
    const l = layoutTimeline(segs, [{ id: "e1", startedAt: "2026-12-01T10:03:00.000Z" }])!;
    expect(l.segments[0]).toMatchObject({ id: "a", leftPct: 0 });
    expect(l.markers[0]!.leftPct).toBeCloseTo(50, 5);
  });
});

describe("upload error classification", () => {
  const err = (status: number, retryable = false, details?: unknown) => new ApiError({ status, code: "X", message: "m", retryable, details });
  it("retries network errors, 429 (honouring Retry-After), 5xx and retryable conflicts", () => {
    expect(classifyError(err(0, true)).result).toBe("retry");
    expect(classifyError(err(429, true, { retryAfterSeconds: 7 }))).toEqual({ result: "retry", retryAfterMs: 7000 });
    expect(classifyError(err(503)).result).toBe("retry");
    expect(classifyError(err(409, true)).result).toBe("retry");
  });
  it("drops what the server will never accept", () => {
    expect(classifyError(err(400)).result).toBe("drop");
    expect(classifyError(err(404)).result).toBe("drop");
    expect(classifyError(err(409)).result).toBe("drop");
  });
});

const chunk = (seq: number): Job => ({ kind: "chunk", sessionId: "s", segmentId: "g", seq, blob: new Blob([`c${seq}`]), endOffsetMs: seq * 4000 });

describe("crash-safe upload queue", () => {
  it("retries through a network outage without losing or reordering chunks", async () => {
    const delivered: number[] = [];
    let online = false;
    const send: Sender = async (job) => {
      if (!online) return { result: "retry" };
      if (job.kind === "chunk") delivered.push(job.seq);
      return { result: "ok" };
    };
    const q = new UploadQueue(new MemoryJobStore(), send, { baseDelayMs: 5, maxDelayMs: 20 });
    q.start();
    for (let i = 0; i < 5; i++) await q.enqueue(chunk(i));
    await new Promise((r) => setTimeout(r, 60));
    expect(delivered).toEqual([]);
    online = true;
    q.flush();
    expect(await q.idle(2000)).toBe(true);
    expect(delivered).toEqual([0, 1, 2, 3, 4]);
    q.stop();
  });

  it("uploads jobs persisted by an earlier page (browser closed mid-interview)", async () => {
    const store = new MemoryJobStore();
    await store.add("media", chunk(7));
    await store.add("media", { kind: "complete", sessionId: "s", segmentId: "g", expectedChunks: 8, durationMs: null, endedAt: "x", reason: "page_closed" });
    const seen: string[] = [];
    const q = new UploadQueue(store, async (j) => {
      seen.push(j.kind === "chunk" ? `chunk${j.seq}` : j.kind);
      return { result: "ok" };
    });
    q.start();
    expect(await q.idle(2000)).toBe(true);
    expect(seen).toEqual(["chunk7", "complete"]);
    q.stop();
  });

  it("drops permanently rejected jobs and keeps alerts flowing while video is backed up", async () => {
    const order: string[] = [];
    const send: Sender = async (job) => {
      if (job.kind === "chunk") return { result: "retry" }; // media lane stuck
      if (job.kind === "event" && job.body.bad) {
        order.push("bad");
        return { result: "drop" };
      }
      order.push(job.kind);
      return { result: "ok" };
    };
    const q = new UploadQueue(new MemoryJobStore(), send, { baseDelayMs: 50, maxDelayMs: 50 });
    const stats = vi.fn();
    q.subscribe(stats);
    q.start();
    await q.enqueue(chunk(0));
    await q.enqueue({ kind: "event", sessionId: "s", body: { bad: true } });
    await q.enqueue({ kind: "event", sessionId: "s", body: {} });
    await q.enqueue({ kind: "snapshot", sessionId: "s", clientEventId: "e", blob: new Blob(["j"]), capturedAt: "x" });
    await new Promise((r) => setTimeout(r, 100));
    expect(order).toEqual(["bad", "event", "snapshot"]);
    expect(stats.mock.calls.at(-1)![0]).toMatchObject({ dropped: 1, pending: 1 });
    q.stop();
  });
});
