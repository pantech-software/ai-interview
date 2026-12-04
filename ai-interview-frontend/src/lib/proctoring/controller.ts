/**
 * Runs proctoring for one interview session in the candidate's browser:
 * camera + microphone → (1) local MediaPipe analysis → rule engine → alerts (+ keyframe evidence),
 *                       (2) MediaRecorder segments → chunked, crash-safe upload.
 * Browser camera events (track ended/muted, permission revoked) become alerts directly.
 *
 * Every alert originates from a real model detection or a real browser event. Nothing is
 * simulated, and nothing here ends or blocks the interview.
 */
import { proctoringApi, sendJob } from "./api";
import { MODEL_INFO, analyseFrame, loadDetectors, type Detectors } from "./detector";
import { SegmentRecorder, captureKeyframe, pickMimeType } from "./recorder";
import { RuleEngine, THRESHOLDS, type EpisodeSignal, type ObjectObs, type Observation } from "./rules";
import { EVENT_LABEL, EVENT_SEVERITY, type ProctoringEvent, type ProctoringEventType, type Severity } from "./types";
import { UploadQueue, createJobStore, type Job, type JobStore, type QueueStats, type Sender } from "./uploadQueue";

export type CameraState = "idle" | "requesting" | "live" | "lost" | "denied" | "unavailable";
export type ModelState = "idle" | "loading" | "ready" | "failed";

export interface AlertView {
  type: ProctoringEventType;
  severity: Severity;
  label: string;
  count: number;
  /** Wall-clock ms of the latest occurrence start. */
  lastAt: number;
  confidence: number | null;
  active: boolean;
}

export interface ProctorState {
  camera: CameraState;
  cameraError: string | null;
  microphone: "unknown" | "granted" | "unavailable";
  models: ModelState;
  modelsError: string | null;
  monitoring: boolean;
  recording: { active: boolean; segmentIndex: number | null; startedAt: number | null; error: string | null };
  live: { faces: number; topFaceScore: number | null; objects: ObjectObs[]; yaw: number | null; pitch: number | null; at: number } | null;
  alerts: AlertView[];
  upload: QueueStats;
  stream: MediaStream | null;
}

const ANALYSE_EVERY_MS = 250;
const MUTE_GRACE_MS = 3000;
const REACQUIRE_EVERY_MS = 3000;
const SEGMENT_META_KEY = "proctoring:open-segments";

const VIDEO_CONSTRAINTS: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } };
const AUDIO_CONSTRAINTS: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true };

type OpenSegments = Record<string, { sessionId: string; chunkCount: number; startedAtPerfOrigin: number }>;

function readOpenSegments(): OpenSegments {
  try {
    return JSON.parse(localStorage.getItem(SEGMENT_META_KEY) ?? "{}") as OpenSegments;
  } catch {
    return {};
  }
}
function writeOpenSegments(v: OpenSegments) {
  try {
    localStorage.setItem(SEGMENT_META_KEY, JSON.stringify(v));
  } catch {
    /* storage full / disabled: the server's stale-segment sweeper still finalizes */
  }
}

export interface ControllerDeps {
  store?: JobStore;
  sender?: Sender;
  newId?: () => string;
}

export class ProctoringController {
  private state: ProctorState = {
    camera: "idle",
    cameraError: null,
    microphone: "unknown",
    models: "idle",
    modelsError: null,
    monitoring: false,
    recording: { active: false, segmentIndex: null, startedAt: null, error: null },
    live: null,
    alerts: [],
    upload: { pending: 0, failingSince: null, lastError: null, dropped: 0 },
    stream: null,
  };
  private listeners = new Set<() => void>();
  readonly queue: UploadQueue;
  private engine: RuleEngine;
  private detectors: Detectors | null = null;
  private video: HTMLVideoElement | null = null;
  private loop: ReturnType<typeof setInterval> | null = null;
  private analysing = false;
  private tick = 0;
  private lastObs: Observation | null = null;
  private recorder: SegmentRecorder | null = null;
  private pendingChunkWrites = new Set<Promise<unknown>>();
  private episodes = new Map<string, Record<string, unknown>>();
  private browserEpisodes: Partial<Record<"camera_unavailable" | "camera_permission_revoked", { id: string; startedAt: number }>> = {};
  private muteTimer: ReturnType<typeof setTimeout> | null = null;
  private reacquireTimer: ReturnType<typeof setTimeout> | null = null;
  private permissionStatus: PermissionStatus | null = null;
  private disposed = false;
  private readonly newId: () => string;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    readonly sessionId: string,
    deps: ControllerDeps = {},
  ) {
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.engine = new RuleEngine(this.newId);
    this.queue = new UploadQueue(deps.store ?? createJobStore(), deps.sender ?? sendJob, {
      onResponse: (job, response) => this.onServerResponse(job, response),
    });
  }

  private retained = 0;
  private started = false;
  private disposeTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Starts the controller on first use. The constructor has no side effects, so React may create
   * and discard instances freely; work begins only when a mounted component retains it.
   */
  retain() {
    this.retained++;
    if (this.disposeTimer) clearTimeout(this.disposeTimer);
    this.disposeTimer = null;
    if (this.started || this.disposed) return;
    this.started = true;
    this.cleanups.push(this.queue.subscribe((upload) => this.set({ upload })) as () => void);
    if (typeof window !== "undefined") {
      const online = () => this.queue.flush();
      const hide = () => this.recorder?.flush();
      window.addEventListener("online", online);
      window.addEventListener("pagehide", hide);
      this.cleanups.push(() => {
        window.removeEventListener("online", online);
        window.removeEventListener("pagehide", hide);
      });
    }
    // Recovery: segments left open by a page that closed get their "complete" (with the chunk
    // count that page produced); all persisted jobs from earlier pages are uploaded.
    void this.recoverOpenSegments().finally(() => this.queue.start());
  }

  /** Disposes shortly after the last release, unless retained again (React StrictMode remount). */
  release() {
    this.retained = Math.max(0, this.retained - 1);
    if (this.retained > 0 || this.disposeTimer) return;
    this.disposeTimer = setTimeout(() => {
      this.disposeTimer = null;
      if (this.retained === 0) this.dispose();
    }, 0);
  }

  // ---- store -------------------------------------------------------------------------------
  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private set(patch: Partial<ProctorState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  // ---- camera + models (pre-consent camera check) ------------------------------------------
  /** Opens camera + microphone and loads the models. Safe to call again (e.g. after a failure). */
  async prepare(): Promise<boolean> {
    if (this.state.camera === "live" && this.state.models === "ready") return true;
    const ok = await this.acquireCamera();
    if (!ok) return false;
    await this.ensureModels();
    this.startLoop();
    return true;
  }

  private async acquireCamera(): Promise<boolean> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.set({ camera: "unavailable", cameraError: "This browser cannot access a camera. Use a recent Chrome, Edge, Firefox or Safari." });
      return false;
    }
    this.set({ camera: "requesting", cameraError: null });
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: VIDEO_CONSTRAINTS, audio: AUDIO_CONSTRAINTS });
      this.set({ microphone: "granted" });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === "NotAllowedError" || name === "SecurityError") {
        this.set({ camera: "denied", cameraError: "Camera or microphone access was blocked. Allow both for this site in the browser's address bar, then try again." });
        return false;
      }
      // Microphone missing/busy: the camera alone still allows monitoring; recording has no audio.
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: VIDEO_CONSTRAINTS });
        this.set({ microphone: "unavailable" });
      } catch (err2) {
        const n2 = (err2 as { name?: string })?.name;
        this.set({
          camera: n2 === "NotAllowedError" ? "denied" : "unavailable",
          cameraError:
            n2 === "NotFoundError" || n2 === "OverconstrainedError"
              ? "No camera was found. Connect a webcam and try again."
              : n2 === "NotReadableError"
                ? "The camera is in use by another application. Close it and try again."
                : "The camera could not be opened.",
        });
        return false;
      }
    }
    this.attachStream(stream);
    await this.watchPermission();
    return true;
  }

  private attachStream(stream: MediaStream) {
    this.state.stream?.getTracks().forEach((t) => t.stop());
    const video = this.video ?? document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    void video.play().catch(() => undefined);
    this.video = video;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener("ended", () => this.onCameraLost("track_ended"));
      track.addEventListener("mute", () => {
        if (this.muteTimer) return;
        this.muteTimer = setTimeout(() => {
          this.muteTimer = null;
          if (track.muted) this.openBrowserEpisode("camera_unavailable", { reason: "track_muted" });
        }, MUTE_GRACE_MS);
      });
      track.addEventListener("unmute", () => {
        if (this.muteTimer) clearTimeout(this.muteTimer);
        this.muteTimer = null;
        this.closeBrowserEpisode("camera_unavailable");
      });
    }
    this.set({ stream, camera: "live", cameraError: null });
  }

  private async watchPermission() {
    if (this.permissionStatus || !navigator.permissions?.query) return;
    try {
      const status = await navigator.permissions.query({ name: "camera" as PermissionName });
      this.permissionStatus = status;
      status.addEventListener("change", () => {
        if (status.state === "denied") {
          this.openBrowserEpisode("camera_permission_revoked", { permission: "denied" });
          this.set({ camera: "denied", cameraError: "Camera permission was revoked. Allow it again to continue being monitored." });
        } else if (status.state === "granted") {
          this.closeBrowserEpisode("camera_permission_revoked");
          if (this.state.camera !== "live") this.scheduleReacquire(0);
        }
      });
    } catch {
      /* Firefox/Safari may not support querying "camera" */
    }
  }

  private async ensureModels() {
    if (this.detectors || this.state.models === "loading") return;
    this.set({ models: "loading", modelsError: null });
    try {
      this.detectors = await loadDetectors();
      this.set({ models: "ready" });
      if (this.state.monitoring) void proctoringApi.reportClient(this.sessionId, this.modelReport()).catch(() => undefined);
    } catch (err) {
      this.set({ models: "failed", modelsError: (err as Error)?.message || "The monitoring models could not be loaded." });
    }
  }

  private modelReport() {
    return {
      faceModel: this.detectors ? `${MODEL_INFO.face} [${this.detectors.delegate}]${this.detectors.landmarks ? "" : " (landmarker unavailable)"}` : "unavailable",
      objectModel: this.detectors?.objects ? `${MODEL_INFO.object} [${this.detectors.delegate}]` : "unavailable",
    };
  }

  private startLoop() {
    if (this.loop) return;
    this.loop = setInterval(() => this.analyse(), ANALYSE_EVERY_MS);
  }

  private stopLoop() {
    if (this.loop) clearInterval(this.loop);
    this.loop = null;
  }

  private analyse() {
    const v = this.video;
    if (this.analysing || !this.detectors || !v || v.readyState < 2 || this.state.camera !== "live") return;
    this.analysing = true;
    try {
      const t = performance.now();
      const obs = analyseFrame(this.detectors, v, t, this.tick++ % 2 === 0);
      if (obs.objects === null && this.lastObs?.objects) {
        // Keep the latest object result for display / keyframe annotation.
      }
      this.lastObs = { ...obs, objects: obs.objects ?? this.lastObs?.objects ?? null };
      const faces = obs.faces ?? [];
      this.set({
        live: {
          faces: faces.filter((f) => f.score >= THRESHOLDS.faceScore).length,
          topFaceScore: faces.length ? Math.max(...faces.map((f) => f.score)) : null,
          objects: (this.lastObs.objects ?? []).filter((o) => o.score >= 0.5),
          yaw: obs.pose?.yaw ?? null,
          pitch: obs.pose?.pitch ?? null,
          at: t,
        },
      });
      if (this.state.monitoring) for (const s of this.engine.process(obs)) void this.onSignal(s);
    } catch {
      // A single failed inference (e.g. GPU context loss) must not stop monitoring.
    } finally {
      this.analysing = false;
    }
  }

  // ---- monitoring + recording ---------------------------------------------------------------
  /** Starts alerting and recording. Call only after consent and once the interview is in progress. */
  async beginMonitoring() {
    if (this.state.monitoring || this.disposed) return;
    if (this.state.camera !== "live" && !(await this.prepare())) {
      this.set({ monitoring: true });
      this.onCameraLost("not_available_at_start");
      return;
    }
    this.set({ monitoring: true });
    this.startLoop();
    void proctoringApi.reportClient(this.sessionId, this.modelReport()).catch(() => undefined);
    await this.startSegment();
  }

  private async startSegment() {
    const stream = this.state.stream;
    if (!stream || this.recorder || this.disposed || !this.state.monitoring) return;
    const mimeType = pickMimeType();
    if (!mimeType) {
      this.set({ recording: { ...this.state.recording, active: false, error: "This browser cannot record video (MediaRecorder unsupported)." } });
      return;
    }
    const track = stream.getVideoTracks()[0];
    const settings = track?.getSettings?.() ?? {};
    let segment: { id: string; index: number } | null = null;
    for (let attempt = 0; attempt < 5 && !segment && !this.disposed; attempt++) {
      try {
        segment = await proctoringApi.createSegment(this.sessionId, {
          mimeType,
          startedAt: new Date().toISOString(),
          width: settings.width ?? null,
          height: settings.height ?? null,
          hasAudio: stream.getAudioTracks().length > 0,
        });
      } catch (err) {
        const status = (err as { status?: number }).status ?? 0;
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          this.set({ recording: { ...this.state.recording, active: false, error: (err as Error).message } });
          return;
        }
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    if (!segment || this.disposed || !this.state.monitoring || this.state.stream !== stream) return;

    const segId = segment.id;
    const open = readOpenSegments();
    open[segId] = { sessionId: this.sessionId, chunkCount: 0, startedAtPerfOrigin: performance.timeOrigin };
    writeOpenSegments(open);

    const rec = new SegmentRecorder(stream, segId, mimeType, {
      onChunk: (seq, blob, endOffsetMs) => {
        const p = this.queue
          .enqueue({ kind: "chunk", sessionId: this.sessionId, segmentId: segId, seq, blob, endOffsetMs })
          .then(() => {
            const o = readOpenSegments();
            if (o[segId]) {
              o[segId]!.chunkCount = Math.max(o[segId]!.chunkCount, seq + 1);
              writeOpenSegments(o);
            }
          });
        this.pendingChunkWrites.add(p);
        void p.finally(() => this.pendingChunkWrites.delete(p));
        return p;
      },
      onError: () => undefined,
    });
    rec.start();
    this.recorder = rec;
    this.set({ recording: { active: true, segmentIndex: segment.index, startedAt: rec.info.startedAtWall, error: null } });
  }

  private async stopSegment(reason: string) {
    const rec = this.recorder;
    if (!rec) return;
    this.recorder = null;
    const info = await rec.stop(reason);
    await Promise.allSettled([...this.pendingChunkWrites]);
    await this.queue.enqueue({
      kind: "complete",
      sessionId: this.sessionId,
      segmentId: rec.info.segmentId,
      expectedChunks: info.chunkCount,
      durationMs: info.durationMs,
      endedAt: info.endedAt,
      reason,
    });
    const open = readOpenSegments();
    delete open[rec.info.segmentId];
    writeOpenSegments(open);
    this.set({ recording: { ...this.state.recording, active: false } });
  }

  private async recoverOpenSegments() {
    if (typeof localStorage === "undefined") return;
    const open = readOpenSegments();
    let changed = false;
    for (const [segmentId, meta] of Object.entries(open)) {
      // Only segments from an EARLIER page (a different performance time origin).
      if (meta.startedAtPerfOrigin === performance.timeOrigin) continue;
      await this.queue.enqueue({
        kind: "complete",
        sessionId: meta.sessionId,
        segmentId,
        expectedChunks: meta.chunkCount,
        durationMs: null,
        endedAt: new Date().toISOString(),
        reason: "page_closed",
      });
      delete open[segmentId];
      changed = true;
    }
    if (changed) writeOpenSegments(open);
  }

  // ---- camera loss / recovery ----------------------------------------------------------------
  private onCameraLost(reason: string) {
    if (this.disposed) return;
    this.set({ camera: this.state.camera === "denied" ? "denied" : "lost", cameraError: "The camera stopped. Reconnecting…", live: null });
    if (this.state.monitoring) {
      for (const s of this.engine.flush()) void this.onSignal(s);
      this.openBrowserEpisode("camera_unavailable", { reason });
      void this.stopSegment("camera_lost");
    }
    this.scheduleReacquire(REACQUIRE_EVERY_MS);
  }

  private scheduleReacquire(delay: number) {
    if (this.reacquireTimer || this.disposed) return;
    this.reacquireTimer = setTimeout(async () => {
      this.reacquireTimer = null;
      if (this.disposed || this.state.camera === "live") return;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: VIDEO_CONSTRAINTS,
          audio: this.state.microphone === "granted" ? AUDIO_CONSTRAINTS : false,
        });
        if (this.disposed) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        this.attachStream(stream);
        this.closeBrowserEpisode("camera_unavailable");
        this.startLoop();
        if (this.state.monitoring) await this.startSegment();
      } catch {
        this.scheduleReacquire(REACQUIRE_EVERY_MS);
      }
    }, delay);
  }

  /** Manual "Reconnect camera" button. */
  reconnect() {
    if (this.reacquireTimer) clearTimeout(this.reacquireTimer);
    this.reacquireTimer = null;
    this.scheduleReacquire(0);
  }

  // ---- alerts --------------------------------------------------------------------------------
  private videoPosition(startPerf: number) {
    const rec = this.recorder;
    if (!rec) return { segmentId: null, videoOffsetMs: null };
    return { segmentId: rec.info.segmentId, videoOffsetMs: Math.max(0, Math.round(startPerf - rec.info.startedAtPerf)) };
  }

  private wall(perf: number) {
    return performance.timeOrigin + perf;
  }

  private async onSignal(s: EpisodeSignal) {
    const startedAtWall = this.wall(s.startedAt);
    if (s.kind === "start") {
      const base = {
        clientEventId: s.id,
        type: s.type,
        startedAt: new Date(startedAtWall).toISOString(),
        ...this.videoPosition(s.startedAt),
      };
      this.episodes.set(s.id, base);
      this.bumpAlert(s.type, startedAtWall, s.confidence, true, true);
      await this.queue.enqueue({ kind: "event", sessionId: this.sessionId, body: { ...base, confidence: s.confidence, details: s.details } });
      await this.snapshot(s);
      return;
    }
    const base = this.episodes.get(s.id);
    if (!base) return;
    if (s.kind === "update") {
      this.bumpAlert(s.type, startedAtWall, s.confidence, true, false);
      await this.queue.enqueue({ kind: "event", sessionId: this.sessionId, body: { ...base, confidence: s.confidence, details: s.details } });
      return;
    }
    const endedAt = this.wall(s.endedAt ?? s.startedAt);
    this.bumpAlert(s.type, startedAtWall, s.confidence, false, false);
    await this.queue.enqueue({
      kind: "event",
      sessionId: this.sessionId,
      body: {
        ...base,
        endedAt: new Date(endedAt).toISOString(),
        durationMs: Math.max(0, Math.round(endedAt - startedAtWall)),
        confidence: s.confidence,
        details: s.details,
      },
    });
  }

  private async snapshot(s: EpisodeSignal) {
    if (!this.video) return;
    const label = (s.details.label as string | undefined) ?? undefined;
    const obj = label ? this.lastObs?.objects?.filter((o) => o.label === label).sort((a, b) => b.score - a.score)[0] : undefined;
    const blob = await captureKeyframe(this.video, obj?.box ? { box: obj.box, label: `${label} ${(obj.score * 100).toFixed(0)}%` } : undefined).catch(() => null);
    if (!blob) return;
    await this.queue.enqueue({ kind: "snapshot", sessionId: this.sessionId, clientEventId: s.id, blob, capturedAt: new Date().toISOString() });
  }

  private openBrowserEpisode(type: "camera_unavailable" | "camera_permission_revoked", details: Record<string, unknown>) {
    if (!this.state.monitoring || this.browserEpisodes[type]) return;
    const id = this.newId();
    const startedAt = Date.now();
    this.browserEpisodes[type] = { id, startedAt };
    const body = {
      clientEventId: id,
      type,
      startedAt: new Date(startedAt).toISOString(),
      confidence: null,
      details: { ...details, source: "browser event" },
      ...this.videoPosition(performance.now()),
    };
    this.episodes.set(id, body);
    this.bumpAlert(type, startedAt, null, true, true);
    void this.queue.enqueue({ kind: "event", sessionId: this.sessionId, body });
  }

  private closeBrowserEpisode(type: "camera_unavailable" | "camera_permission_revoked") {
    const ep = this.browserEpisodes[type];
    if (!ep) return;
    delete this.browserEpisodes[type];
    const base = this.episodes.get(ep.id);
    const now = Date.now();
    this.bumpAlert(type, ep.startedAt, null, false, false);
    if (base) void this.queue.enqueue({ kind: "event", sessionId: this.sessionId, body: { ...base, endedAt: new Date(now).toISOString(), durationMs: now - ep.startedAt } });
  }

  private bumpAlert(type: ProctoringEventType, at: number, confidence: number | null, active: boolean, newOccurrence: boolean) {
    const alerts = [...this.state.alerts];
    const i = alerts.findIndex((a) => a.type === type);
    const prev = i >= 0 ? alerts[i]! : null;
    const next: AlertView = {
      type,
      severity: EVENT_SEVERITY[type],
      label: EVENT_LABEL[type],
      count: (prev?.count ?? 0) + (newOccurrence ? 1 : 0),
      lastAt: newOccurrence || !prev ? at : prev.lastAt,
      confidence: confidence ?? prev?.confidence ?? null,
      active,
    };
    if (i >= 0) alerts[i] = next;
    else alerts.push(next);
    this.set({ alerts });
  }

  private onServerResponse(job: Job, response: unknown) {
    if (job.kind !== "event" || job.sessionId !== this.sessionId) return;
    const esc = (response as { escalation?: ProctoringEvent | null } | undefined)?.escalation;
    if (esc) this.bumpAlert(esc.type, Date.parse(esc.startedAt), esc.confidence, false, true);
  }

  // ---- teardown ------------------------------------------------------------------------------
  /** Ends monitoring and recording (interview finished / page left). Uploads keep draining. */
  async stop(reason = "interview_ended") {
    if (this.state.monitoring) {
      for (const s of this.engine.flush()) await this.onSignal(s);
      this.closeBrowserEpisode("camera_unavailable");
      this.closeBrowserEpisode("camera_permission_revoked");
    }
    // Before any await: track mute/ended events fired during teardown must not open new episodes.
    this.set({ monitoring: false });
    this.stopLoop();
    await this.stopSegment(reason);
    this.releaseCamera();
  }

  private releaseCamera() {
    if (this.reacquireTimer) clearTimeout(this.reacquireTimer);
    this.reacquireTimer = null;
    this.state.stream?.getTracks().forEach((t) => t.stop());
    if (this.video) this.video.srcObject = null;
    this.set({ stream: null, camera: "idle", live: null });
  }

  /** Releases everything except persisted upload jobs (they resume on the next page). */
  dispose() {
    if (this.disposed) return;
    void this.stop("page_left").finally(() => {
      this.disposed = true;
      this.queue.stop();
      this.cleanups.forEach((c) => c());
    });
  }
}
