"use client";

import { useEffect, useRef, useState } from "react";
import { Alert, Button, Card, Spinner, cn } from "@/components/ui";
import type { AlertView, ProctorState, ProctoringController } from "@/lib/proctoring/controller";
import { EVENT_LABEL } from "@/lib/proctoring/types";

const pct = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function CameraPreview({ stream, className, label = "Your camera" }: { stream: MediaStream | null; className?: string; label?: string }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.srcObject = stream;
    if (stream) void v.play().catch(() => undefined);
  }, [stream]);
  return (
    <div className={cn("relative overflow-hidden rounded-lg bg-black", className)}>
      {/* Mirrored for the candidate only; the recording is not mirrored. */}
      <video ref={ref} muted playsInline aria-label={label} className="h-full w-full -scale-x-100 object-cover" />
      {!stream && <p className="absolute inset-0 flex items-center justify-center text-xs text-white/70">Camera off</p>}
    </div>
  );
}

/** Live readout of what the models currently see, used in the pre-interview camera check. */
function LiveCheck({ state }: { state: ProctorState }) {
  if (state.models === "loading") {
    return (
      <p className="text-xs text-muted">
        <Spinner className="mr-1 h-3 w-3" /> Loading the on-device monitoring models…
      </p>
    );
  }
  if (state.models === "failed") {
    return <p className="text-xs text-warning">Monitoring models could not be loaded ({state.modelsError}). You can still continue; recording works without them.</p>;
  }
  if (!state.live) return null;
  const faceOk = state.live.faces === 1;
  return (
    <ul className="space-y-1 text-xs" aria-live="polite">
      <li className={faceOk ? "text-success" : "text-warning"}>
        {state.live.faces === 0
          ? "No face detected. Sit in front of the camera with your face well lit."
          : state.live.faces === 1
            ? `Face detected (confidence ${pct(state.live.topFaceScore)}).`
            : `${state.live.faces} faces detected. Only you should be in view.`}
      </li>
      {state.live.objects.filter((o) => o.label !== "person").map((o, i) => (
        <li key={i} className="text-warning">
          Detected in view: {o.label} ({pct(o.score)}). Remove it before starting.
        </li>
      ))}
      <li className="text-muted">Microphone: {state.microphone === "granted" ? "on" : state.microphone === "unavailable" ? "not available (video only)" : "…"}</li>
    </ul>
  );
}

export function ProctoringGate({
  ctrl,
  state,
  disclosures,
  retentionDays,
  resume,
  busy,
  error,
  onAccept,
}: {
  ctrl: ProctoringController;
  state: ProctorState | null;
  disclosures: string[];
  retentionDays: number | null;
  resume: boolean;
  busy: boolean;
  error: string | null;
  onAccept: () => void;
}) {
  const [agreed, setAgreed] = useState(resume);
  const cameraLive = state?.camera === "live";
  return (
    <Card className="flex flex-col gap-4" >
      <div>
        <h2 className="text-lg font-semibold">{resume ? "Resume your monitored interview" : "This interview is monitored and recorded"}</h2>
        <p className="mt-1 text-sm text-muted">
          {resume
            ? "You already agreed to monitoring. Turn your camera back on to continue. A new recording segment starts."
            : "Please read how your camera and microphone are used before you start."}
        </p>
      </div>
      {!resume && (
        <ul className="list-disc space-y-1.5 pl-5 text-sm" data-testid="proctoring-disclosures">
          {disclosures.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
      <div className="grid gap-4 sm:grid-cols-[240px_minmax(0,1fr)]">
        <CameraPreview stream={state?.stream ?? null} className="aspect-[4/3] w-full" />
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">Camera & microphone check</p>
          {!cameraLive && (
            <Button variant="secondary" className="self-start" onClick={() => void ctrl.prepare()} loading={state?.camera === "requesting"}>
              {state?.camera === "denied" || state?.camera === "unavailable" ? "Try again" : "Turn on camera & microphone"}
            </Button>
          )}
          {state?.cameraError && <p className="text-xs text-danger" role="alert">{state.cameraError}</p>}
          {cameraLive && state && <LiveCheck state={state} />}
        </div>
      </div>
      {!resume && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>
            I understand and consent to webcam and microphone recording and on-device monitoring for this interview
            {retentionDays ? `, and to the recording being kept for up to ${retentionDays} days` : ""}.
          </span>
        </label>
      )}
      {error && <Alert>{error}</Alert>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={onAccept} disabled={!agreed || !cameraLive || busy} loading={busy}>
          {resume ? "Resume interview" : "I agree, start the interview"}
        </Button>
        <p className="text-xs text-muted">If you do not agree, leave this page. Nothing is recorded until you agree.</p>
      </div>
    </Card>
  );
}

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

function duration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Webcam preview, recording indicator, monitoring status and per-category alert counts. */
export function ProctoringPanel({ ctrl, state }: { ctrl: ProctoringController; state: ProctorState }) {
  const now = useNow(1000);
  const rec = state.recording;
  const monitoringLabel =
    state.camera === "lost"
      ? "Camera disconnected, reconnecting…"
      : state.camera === "denied"
        ? "Camera permission revoked"
        : !state.monitoring
          ? "Monitoring stopped"
          : state.models === "ready"
            ? "Monitoring active (on-device)"
            : state.models === "loading"
              ? "Loading monitoring models…"
              : "Monitoring models unavailable: recording only";
  const monitoringTone = state.camera !== "live" ? "text-danger" : state.models === "ready" && state.monitoring ? "text-success" : "text-warning";
  return (
    <Card className="flex flex-col gap-3 p-4" >
      <div className="flex items-center gap-2">
        <p className="mr-auto text-xs font-medium uppercase tracking-wide text-muted">Proctoring</p>
        {rec.active ? (
          <span className="flex items-center gap-1.5 text-xs font-semibold text-danger" data-testid="recording-indicator">
            <span aria-hidden className="h-2.5 w-2.5 animate-pulse rounded-full bg-danger" />
            REC {rec.startedAt ? duration(now - rec.startedAt) : ""}
          </span>
        ) : (
          <span className="text-xs text-muted">Not recording</span>
        )}
      </div>
      <CameraPreview stream={state.stream} className="aspect-[4/3] w-full" />
      <p className={cn("text-xs font-medium", monitoringTone)} role="status">
        {monitoringLabel}
      </p>
      {(state.camera === "lost" || state.camera === "denied") && (
        <Button variant="secondary" className="self-start px-3 py-1 text-xs" onClick={() => ctrl.reconnect()}>
          Reconnect camera
        </Button>
      )}
      {rec.error && <p className="text-xs text-warning">Recording: {rec.error}</p>}
      {state.alerts.length > 0 ? (
        <ul className="space-y-1 text-xs" aria-label="Monitoring alerts">
          {state.alerts.map((a) => (
            <li key={a.type} className="flex items-center gap-2">
              <span aria-hidden className={cn("h-2 w-2 rounded-full", a.severity === "red" ? "bg-danger" : "bg-warning")} />
              <span className="mr-auto">{a.label}</span>
              <span className="text-muted">×{a.count}</span>
            </li>
          ))}
        </ul>
      ) : (
        state.monitoring && <p className="text-xs text-muted">No alerts.</p>
      )}
      {(state.upload.pending > 0 || state.upload.failingSince) && (
        <p className={cn("text-xs", state.upload.failingSince ? "text-warning" : "text-muted")}>
          {state.upload.failingSince
            ? `Upload paused (connection problem). ${state.upload.pending} item(s) saved on this device and will retry automatically.`
            : `Uploading recording… ${state.upload.pending} item(s) queued.`}
        </p>
      )}
      <p className="text-[11px] leading-snug text-muted">
        Alerts are reviewed by a person and never end your interview automatically.
      </p>
    </Card>
  );
}

/** The current alert status: a red banner for RED alerts, amber for warnings. */
export function ProctoringAlertBanner({ alerts }: { alerts: AlertView[] }) {
  const now = useNow(1000);
  const recent = alerts
    .filter((a) => a.active || now - a.lastAt < 20_000)
    .sort((a, b) => (a.severity === b.severity ? b.lastAt - a.lastAt : a.severity === "red" ? -1 : 1));
  const top = recent[0];
  if (!top) return null;
  const red = top.severity === "red";
  return (
    <div
      role="alert"
      data-testid="proctoring-alert-banner"
      data-severity={top.severity}
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border px-4 py-2.5 text-sm",
        red ? "border-danger bg-danger text-white" : "border-warning/50 bg-surface text-warning",
      )}
    >
      <strong className="uppercase tracking-wide">{red ? "Red alert" : "Warning"}</strong>
      <span className="font-medium">{EVENT_LABEL[top.type]}</span>
      <span className={red ? "text-white/85" : "text-muted"}>at {clock(top.lastAt)}</span>
      <span className={red ? "text-white/85" : "text-muted"}>confidence {pct(top.confidence)}</span>
      <span className={red ? "text-white/85" : "text-muted"}>occurrences {top.count}</span>
      {recent.length > 1 && <span className={red ? "text-white/85" : "text-muted"}>+{recent.length - 1} more</span>}
    </div>
  );
}
