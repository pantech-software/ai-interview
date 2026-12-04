"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Select, cn } from "@/components/ui";
import { layoutTimeline, type PlayableSegment } from "@/lib/proctoring/timeline";
import { EVENT_LABEL, type ProctoringEvent } from "@/lib/proctoring/types";
import { formatDateTime, formatOffset } from "./RequireReviewer";

export interface SeekRequest {
  segmentId: string;
  offsetMs: number;
  nonce: number;
}

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
/** Start evidence playback a little before the alert so the lead-up is visible. */
export const LEAD_IN_MS = 3000;

export function ReviewPlayer({
  segments,
  urls,
  events,
  seek,
  selectedEventId,
  onSelectEvent,
  onMediaError,
  notSeekable,
}: {
  segments: PlayableSegment[];
  urls: Record<string, string>;
  events: ProctoringEvent[];
  seek: SeekRequest | null;
  selectedEventId: string | null;
  onSelectEvent: (e: ProctoringEvent) => void;
  onMediaError: () => void;
  notSeekable: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [segId, setSegId] = useState<string | null>(segments[0]?.id ?? null);
  const [rate, setRate] = useState(1);
  const [position, setPosition] = useState(0); // ms into the current segment
  const pendingSeek = useRef<{ offsetMs: number; play: boolean } | null>(null);
  // The src only changes on a segment switch (or after a refreshed grant following an error),
  // never on a routine grant refresh, so playback is not interrupted.
  const [srcFor, setSrcFor] = useState<{ segId: string; url: string } | null>(null);
  const [errored, setErrored] = useState(false);
  const lastErrorAt = useRef(0);
  // Adjust state during render (no effect): pin the first URL, or adopt a fresh one after an error.
  if (segId && urls[segId] && (srcFor?.segId !== segId || (errored && urls[segId] !== srcFor.url))) {
    setSrcFor({ segId, url: urls[segId]! });
    if (errored) setErrored(false);
  }
  const src = srcFor?.segId === segId ? srcFor.url : null;

  const seg = segments.find((s) => s.id === segId) ?? null;
  const layout = useMemo(() => layoutTimeline(segments, events), [segments, events]);

  const goTo = (id: string, offsetMs: number, play: boolean) => {
    const v = videoRef.current;
    if (id === segId && v && v.readyState >= 1) {
      v.currentTime = offsetMs / 1000;
      if (play) void v.play().catch(() => undefined);
      return;
    }
    pendingSeek.current = { offsetMs, play };
    setSegId(id);
  };

  useEffect(() => {
    if (seek) goTo(seek.segmentId, Math.max(0, seek.offsetMs - LEAD_IN_MS), true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seek?.nonce]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }, [rate, src]);

  const onLoaded = () => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = rate;
    const p = pendingSeek.current;
    pendingSeek.current = null;
    if (p) {
      v.currentTime = p.offsetMs / 1000;
      if (p.play) void v.play().catch(() => undefined);
    }
  };

  const onEnded = () => {
    const i = segments.findIndex((s) => s.id === segId);
    const next = segments[i + 1];
    if (next) goTo(next.id, 0, true);
  };

  const onError = () => {
    // Most likely the signed URL expired: get a fresh grant and resume at the same position.
    if (Date.now() - lastErrorAt.current < 15_000 || !segId) return;
    lastErrorAt.current = Date.now();
    pendingSeek.current = { offsetMs: position, play: !videoRef.current?.paused };
    setErrored(true);
    onMediaError();
  };

  const clickTimeline = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!layout) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const at = layout.startMs + ((e.clientX - rect.left) / rect.width) * (layout.endMs - layout.startMs);
    const target = segments.find((s) => at >= s.startMs && at <= s.startMs + s.durationMs);
    if (target) goTo(target.id, at - target.startMs, true);
  };

  const playheadPct =
    layout && seg ? (((seg.startMs + position) - layout.startMs) / (layout.endMs - layout.startMs)) * 100 : null;
  const severityOf = new Map(events.map((e) => [e.id, e.severity]));

  if (!segments.length) {
    return <p className="rounded-lg bg-surface-2 p-6 text-sm text-muted">No playable recording is available for this interview.</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <video
        ref={videoRef}
        src={src ?? undefined}
        controls
        playsInline
        preload="metadata"
        className="aspect-video w-full rounded-lg bg-black"
        onLoadedMetadata={onLoaded}
        onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime * 1000)}
        onEnded={onEnded}
        onError={onError}
        aria-label="Interview recording"
      />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted">
          Segment {seg ? seg.index + 1 : "—"} of {segments.length} · {formatOffset(position)}
          {seg ? ` / ${formatOffset(seg.durationMs)}` : ""} · {seg ? formatDateTime(seg.startMs + position) : ""}
        </span>
        <label className="ml-auto flex items-center gap-1.5">
          Speed
          <Select aria-label="Playback speed" className="w-auto py-0.5 text-xs" value={rate} onChange={(e) => setRate(Number(e.target.value))}>
            {RATES.map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </Select>
        </label>
        {segments.length > 1 &&
          segments.map((s) => (
            <Button key={s.id} variant={s.id === segId ? "primary" : "secondary"} className="px-2 py-0.5 text-xs" onClick={() => goTo(s.id, 0, false)}>
              Part {s.index + 1}
            </Button>
          ))}
      </div>
      {notSeekable && (
        <p className="text-xs text-warning">
          Part of this recording was stored without a seek index (ffmpeg was not available on the server). Playback works; jumping
          to a timestamp may be slow or approximate.
        </p>
      )}
      {layout && (
        <div>
          <div
            className="relative h-8 cursor-pointer rounded bg-surface-2"
            onClick={clickTimeline}
            role="presentation"
            aria-label="Recording timeline"
          >
            {layout.segments.map((s) => (
              <div key={s.id} className="absolute inset-y-2 rounded bg-muted/30" style={{ left: `${s.leftPct}%`, width: `${s.widthPct}%` }} />
            ))}
            {layout.markers.map((m) => {
              const ev = events.find((e) => e.id === m.eventId)!;
              return (
                <button
                  key={m.eventId}
                  type="button"
                  title={`${EVENT_LABEL[ev.type]} · ${formatDateTime(ev.startedAt)}`}
                  aria-label={`Jump to ${EVENT_LABEL[ev.type]} at ${formatDateTime(ev.startedAt)}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectEvent(ev);
                  }}
                  className={cn(
                    "absolute top-0 h-8 w-1.5 -translate-x-1/2 rounded-sm",
                    severityOf.get(m.eventId) === "red" ? "bg-danger" : "bg-warning",
                    selectedEventId === m.eventId && "ring-2 ring-fg",
                  )}
                  style={{ left: `${m.leftPct}%` }}
                />
              );
            })}
            {playheadPct != null && (
              <div aria-hidden className="pointer-events-none absolute inset-y-0 w-0.5 bg-accent" style={{ left: `${Math.max(0, Math.min(100, playheadPct))}%` }} />
            )}
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-muted">
            <span>{formatDateTime(layout.startMs)}</span>
            <span>{formatDateTime(layout.endMs)}</span>
          </div>
        </div>
      )}
    </div>
  );
}
