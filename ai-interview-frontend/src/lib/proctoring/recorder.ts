/**
 * One recording segment = one MediaRecorder run over the candidate's camera + microphone stream.
 * Chunks are emitted every `timesliceMs` and handed to `onChunk` (which persists them before any
 * upload). A new segment starts after a page reload or a camera reconnect, because MediaRecorder
 * output from separate runs cannot be concatenated into one valid file.
 */
export const RECORDING_MIME_CANDIDATES = [
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9,opus",
  "video/webm",
  "video/mp4;codecs=avc1,mp4a",
  "video/mp4",
];

export function pickMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  for (const m of RECORDING_MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export interface SegmentInfo {
  segmentId: string;
  /** Wall-clock time of the recorder start (offset 0 of this segment's media). */
  startedAtWall: number;
  /** performance.now() at the recorder start, for drift-free offsets. */
  startedAtPerf: number;
}

export interface StopInfo {
  chunkCount: number;
  durationMs: number;
  endedAt: string;
  reason: string;
}

export class SegmentRecorder {
  private recorder: MediaRecorder;
  private seq = 0;
  private stopping: Promise<StopInfo> | null = null;
  private stopReason = "completed";
  readonly info: SegmentInfo;

  constructor(
    stream: MediaStream,
    segmentId: string,
    mimeType: string,
    private readonly handlers: {
      onChunk: (seq: number, blob: Blob, endOffsetMs: number) => void | Promise<void>;
      onError?: (err: unknown) => void;
    },
    private readonly timesliceMs = 4000,
  ) {
    this.recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: 600_000,
      audioBitsPerSecond: 64_000,
    });
    this.info = { segmentId, startedAtWall: Date.now(), startedAtPerf: performance.now() };
    this.recorder.ondataavailable = (e) => {
      if (!e.data || e.data.size === 0) return;
      const seq = this.seq++;
      void Promise.resolve(this.handlers.onChunk(seq, e.data, this.offsetNow())).catch((err) => this.handlers.onError?.(err));
    };
    this.recorder.onerror = (e) => this.handlers.onError?.(e);
  }

  start() {
    this.recorder.start(this.timesliceMs);
    this.info.startedAtWall = Date.now();
    this.info.startedAtPerf = performance.now();
  }

  get state() {
    return this.recorder.state;
  }

  get chunkCount() {
    return this.seq;
  }

  offsetNow() {
    return performance.now() - this.info.startedAtPerf;
  }

  /** Flushes the current partial chunk (e.g. on pagehide) without stopping. */
  flush() {
    if (this.recorder.state === "recording") this.recorder.requestData();
  }

  /** Stops and resolves after the final chunk has been handed to onChunk. */
  stop(reason = "completed"): Promise<StopInfo> {
    if (this.stopping) return this.stopping;
    this.stopReason = reason;
    this.stopping = new Promise<StopInfo>((resolve) => {
      const done = () =>
        resolve({
          // ondataavailable for the last chunk fires before onstop.
          chunkCount: this.seq,
          durationMs: Math.round(this.offsetNow()),
          endedAt: new Date().toISOString(),
          reason: this.stopReason,
        });
      if (this.recorder.state === "inactive") return done();
      this.recorder.addEventListener("stop", () => setTimeout(done, 0), { once: true });
      try {
        this.recorder.stop();
      } catch {
        done();
      }
    });
    return this.stopping;
  }
}

/** Captures the current video frame as a JPEG evidence keyframe, with the detection box drawn. */
export async function captureKeyframe(
  video: HTMLVideoElement,
  annotate?: { box?: { x: number; y: number; w: number; h: number }; label?: string },
): Promise<Blob | null> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(1, 640 / vw);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  if (annotate?.box) {
    const { x, y, w, h } = annotate.box;
    ctx.strokeStyle = "#ef4444";
    ctx.lineWidth = 3;
    ctx.strokeRect(x * canvas.width, y * canvas.height, w * canvas.width, h * canvas.height);
    if (annotate.label) {
      ctx.fillStyle = "#ef4444";
      ctx.font = "bold 14px sans-serif";
      ctx.fillText(annotate.label, x * canvas.width + 4, Math.max(14, y * canvas.height - 4));
    }
  }
  ctx.fillStyle = "rgba(0,0,0,0.55)";
  ctx.fillRect(0, canvas.height - 20, canvas.width, 20);
  ctx.fillStyle = "#fff";
  ctx.font = "12px monospace";
  ctx.fillText(new Date().toISOString(), 6, canvas.height - 6);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/jpeg", 0.8));
}
