/**
 * Maps alerts onto the recording. A recording can have several segments (page reload, camera
 * reconnect). Each segment knows its wall-clock start; each alert carries the segment that was
 * recording when it started and its offset into that segment (measured with the monotonic clock
 * in the candidate's browser). Alerts without a segment (camera was off) are placed by wall time.
 */
import type { ProctoringEvent, RecordingSegment } from "./types";

export interface PlayableSegment {
  id: string;
  index: number;
  startMs: number;
  durationMs: number;
}

export interface Position {
  segmentId: string;
  offsetMs: number;
  /** false when the alert happened while nothing was recording (nearest recorded moment). */
  exact: boolean;
}

export function toPlayable(segments: RecordingSegment[]): PlayableSegment[] {
  return segments
    .filter((s) => s.playable)
    .map((s) => ({ id: s.id, index: s.index, startMs: Date.parse(s.startedAt), durationMs: Math.max(0, s.durationMs) }))
    .sort((a, b) => a.startMs - b.startMs);
}

export function locateEvent(e: Pick<ProctoringEvent, "segmentId" | "videoOffsetMs" | "startedAt">, segs: PlayableSegment[]): Position | null {
  if (!segs.length) return null;
  const own = e.segmentId ? segs.find((s) => s.id === e.segmentId) : undefined;
  if (own && e.videoOffsetMs != null) {
    return { segmentId: own.id, offsetMs: Math.min(e.videoOffsetMs, own.durationMs || e.videoOffsetMs), exact: true };
  }
  const at = Date.parse(e.startedAt);
  const containing = segs.find((s) => at >= s.startMs && at <= s.startMs + s.durationMs);
  if (containing) return { segmentId: containing.id, offsetMs: at - containing.startMs, exact: true };
  // Not recorded at that moment (e.g. camera disconnected): jump to the nearest recorded moment.
  let best: Position | null = null;
  let bestDist = Infinity;
  for (const s of segs) {
    const end = s.startMs + s.durationMs;
    const dist = at < s.startMs ? s.startMs - at : at - end;
    if (dist < bestDist) {
      bestDist = dist;
      best = { segmentId: s.id, offsetMs: at < s.startMs ? 0 : s.durationMs, exact: false };
    }
  }
  return best;
}

export interface TimelineLayout {
  startMs: number;
  endMs: number;
  segments: { id: string; leftPct: number; widthPct: number }[];
  markers: { eventId: string; leftPct: number }[];
}

export function layoutTimeline(segs: PlayableSegment[], events: Pick<ProctoringEvent, "id" | "startedAt">[]): TimelineLayout | null {
  const times = [
    ...segs.flatMap((s) => [s.startMs, s.startMs + s.durationMs]),
    ...events.map((e) => Date.parse(e.startedAt)),
  ].filter(Number.isFinite);
  if (!times.length) return null;
  const startMs = Math.min(...times);
  const endMs = Math.max(...times, startMs + 1000);
  const span = endMs - startMs;
  const pct = (t: number) => Math.max(0, Math.min(100, ((t - startMs) / span) * 100));
  return {
    startMs,
    endMs,
    segments: segs.map((s) => ({ id: s.id, leftPct: pct(s.startMs), widthPct: Math.max(0.3, pct(s.startMs + s.durationMs) - pct(s.startMs)) })),
    markers: events.map((e) => ({ eventId: e.id, leftPct: pct(Date.parse(e.startedAt)) })),
  };
}
