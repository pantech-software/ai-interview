/**
 * Framework-free speech capture for ONE spoken answer, on top of the browser Web Speech API.
 *
 * - Continuous recognition with interim results; finals are keyed by result index, so a
 *   re-delivered result event never duplicates text.
 * - Silence debounce: once speech has been heard, `silenceMs` without any new result finishes
 *   the answer. recognition.stop() is called first so the browser flushes its last final result;
 *   only FINAL text is ever emitted (never interim-only text).
 * - The browser ending recognition on its own (Chrome stops after a pause or ~60 s, mobile stops
 *   after each phrase, transient network errors) restarts it, keeping the text captured so far.
 *   Restarts are bounded.
 * - Fatal errors (permission denied, no microphone, unsupported language) stop capture and are
 *   reported once; recoverable ones (no-speech, network) are retried first.
 * - start() while active is refused: there is never more than one microphone session.
 */

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}
export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [index: number]: SpeechRecognitionResultLike };
}
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

export type CaptureStatus = "idle" | "starting" | "listening" | "speaking" | "finishing";

export type CaptureErrorCode =
  | "permission-denied"
  | "no-microphone"
  | "no-speech"
  | "network"
  | "unsupported"
  | "language-not-supported"
  | "start-failed";

/** Human-readable error category shown to the candidate. */
export const CAPTURE_ERROR_CATEGORY: Record<CaptureErrorCode, string> = {
  "permission-denied": "Microphone permission denied",
  "no-microphone": "No microphone found",
  "no-speech": "No speech detected",
  network: "Speech recognition network error",
  unsupported: "Browser not supported",
  "language-not-supported": "Language not supported",
  "start-failed": "Microphone could not start",
};

export interface CaptureError {
  code: CaptureErrorCode;
  message: string;
  /** Recoverable errors leave the conversation in voice mode; the user can tap to try again. */
  recoverable: boolean;
}

export interface SpeechCaptureOptions {
  createRecognition: () => SpeechRecognitionLike | null;
  lang: string;
  /** Silence after the last recognised speech before the answer is submitted. */
  silenceMs: number;
  /** Restarts allowed per answer while waiting for speech (Chrome ends after ~8 s of silence). */
  maxRestarts?: number;
  /** Restarts allowed per answer after network errors. */
  maxNetworkRestarts?: number;
  /**
   * How long to wait for the engine's final result after stop(). Chrome's finals come from a
   * server and can take several seconds; the old 2.5 s limit dropped real answers.
   */
  finishTimeoutMs?: number;
  onStatus?: (status: CaptureStatus) => void;
  onTranscript?: (t: { final: string; interim: string }) => void;
  /** The complete final transcript of the answer (non-empty). Called at most once per start(). */
  onComplete?: (text: string) => void;
  onError?: (error: CaptureError) => void;
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Appends a final segment, tolerating engines that repeat earlier text: Android Chrome returns
 * cumulative finals ("hello" → "hello world"), and some engines re-send the last phrase.
 */
export function appendSegment(acc: string, next: string): string {
  const a = acc.trim();
  const n = next.trim();
  if (!n) return a;
  if (!a) return n;
  const na = norm(a);
  const nn = norm(n);
  if (nn.startsWith(na)) return n; // cumulative: the new segment already contains everything
  if (na.endsWith(nn)) return a; // duplicate of what we already have
  return `${a} ${n}`;
}

const FATAL: Record<string, CaptureError> = {
  "not-allowed": {
    code: "permission-denied",
    message: "Microphone access was denied. Allow the microphone in your browser settings, or type your answer.",
    recoverable: false,
  },
  "service-not-allowed": {
    code: "permission-denied",
    message: "Speech recognition is blocked in this browser. Type your answer instead.",
    recoverable: false,
  },
  "audio-capture": {
    code: "no-microphone",
    message: "No microphone was found. Connect one, or type your answer.",
    recoverable: false,
  },
  "language-not-supported": {
    code: "language-not-supported",
    message: "Speech recognition does not support this interview's language in this browser. Type your answer instead.",
    recoverable: false,
  },
};

export class SpeechCapture {
  private rec: SpeechRecognitionLike | null = null;
  private status: CaptureStatus = "idle";
  /** Incremented on every start/cancel; events from older recognition instances are ignored. */
  private run = 0;
  private committed = "";
  private segments = new Map<number, string>();
  private interim = "";
  private restarts = 0;
  private networkRestarts = 0;
  private finishing = false;
  /** Finish requested by the user ("I'm done") rather than by silence. */
  private manualFinish = false;
  private fatal: CaptureError | null = null;
  private lastTransient: string | null = null;
  private silenceTimer: unknown = null;
  private finishTimer: unknown = null;
  private restartTimer: unknown = null;
  private readonly timers: NonNullable<SpeechCaptureOptions["timers"]>;

  constructor(private opts: SpeechCaptureOptions) {
    this.timers = opts.timers ?? {
      set: (fn, ms) => setTimeout(fn, ms),
      clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
  }

  get state(): CaptureStatus {
    return this.status;
  }

  get active(): boolean {
    return this.status !== "idle";
  }

  configure(patch: Partial<Pick<SpeechCaptureOptions, "lang" | "silenceMs">>) {
    this.opts = { ...this.opts, ...patch };
  }

  /** Final text captured so far in this answer. */
  get finalText(): string {
    let text = this.committed;
    for (const i of [...this.segments.keys()].sort((a, b) => a - b)) text = appendSegment(text, this.segments.get(i)!);
    return text;
  }

  /** Begins capturing one answer. Returns false if capture is already running. */
  start(): boolean {
    if (this.status !== "idle") return false;
    this.run++;
    this.committed = "";
    this.segments.clear();
    this.interim = "";
    this.restarts = 0;
    this.networkRestarts = 0;
    this.finishing = false;
    this.manualFinish = false;
    this.fatal = null;
    this.lastTransient = null;
    this.setStatus("starting");
    return this.open();
  }

  /** "Finish speaking": submit what has been said now, without waiting for silence. */
  finish(): void {
    if (this.status === "idle" || this.finishing) return;
    this.manualFinish = true;
    this.beginFinish();
  }

  /** Stops capture and discards everything. No callbacks fire. */
  cancel(): void {
    if (this.status === "idle" && !this.rec) return;
    this.run++;
    this.clearTimers();
    const rec = this.rec;
    this.rec = null;
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = rec.onstart = null;
      try {
        rec.abort();
      } catch {
        /* already stopped */
      }
    }
    this.finishing = false;
    this.interim = "";
    this.setStatus("idle");
  }

  dispose(): void {
    this.cancel();
  }

  // ---------------------------------------------------------------------------------------

  private open(): boolean {
    const rec = this.opts.createRecognition();
    if (!rec) {
      this.fail({ code: "unsupported", message: "Speech recognition is not supported in this browser. Type your answer instead.", recoverable: false });
      return false;
    }
    const run = this.run;
    rec.lang = this.opts.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onstart = () => {
      if (run !== this.run) return;
      if (!this.finishing) this.setStatus(this.hasText() ? "speaking" : "listening");
    };
    rec.onresult = (e) => run === this.run && this.handleResult(e);
    rec.onerror = (e) => run === this.run && this.handleError(e.error);
    rec.onend = () => run === this.run && this.handleEnd();
    this.rec = rec;
    try {
      rec.start();
      return true;
    } catch (err) {
      this.rec = null;
      this.fail({ code: "start-failed", message: `Could not start the microphone: ${(err as Error)?.message ?? "unknown error"}`, recoverable: true });
      return false;
    }
  }

  private hasText() {
    return !!(this.finalText || this.interim.trim());
  }

  private handleResult(e: SpeechRecognitionEventLike) {
    let interim = "";
    // Walk every result (not only from resultIndex): finals are stored by index, so
    // re-delivered events are idempotent.
    for (let i = 0; i < e.results.length; i++) {
      const r = e.results[i]!;
      const text = (r[0]?.transcript ?? "").trim();
      if (!text) continue;
      if (r.isFinal) this.segments.set(i, text);
      else interim = interim ? `${interim} ${text}` : text;
    }
    this.interim = interim;
    this.lastTransient = null;
    this.opts.onTranscript?.({ final: this.finalText, interim: this.interim });
    if (this.finishing) return;
    if (this.hasText()) {
      this.setStatus("speaking");
      this.armSilence();
    }
  }

  private handleError(error: string) {
    if (error === "aborted") return;
    const fatal = FATAL[error];
    if (fatal) {
      this.fatal = fatal;
      return; // `end` follows and reports it
    }
    // no-speech, network, and anything unknown: transient, handled on `end`.
    this.lastTransient = error;
  }

  private handleEnd() {
    // Keep what this recognition instance finalised; a restart gets fresh result indexes.
    // Some engines (notably mobile Chrome) end a session without marking the last phrase final:
    // once the session has ENDED, its last interim is the engine's complete transcript of it.
    this.committed = appendSegment(this.finalText, this.interim);
    this.interim = "";
    this.segments.clear();
    this.rec = null;
    if (this.fatal) {
      const err = this.fatal;
      this.clearTimers();
      this.setStatus("idle");
      this.opts.onError?.(err);
      return;
    }
    if (this.finishing) {
      this.complete();
      return;
    }
    // The browser ended recognition on its own: keep listening for the same answer.
    const network = this.lastTransient === "network";
    const budgetLeft = network
      ? this.networkRestarts < (this.opts.maxNetworkRestarts ?? 5)
      : this.restarts < (this.opts.maxRestarts ?? 40);
    if (budgetLeft) {
      if (network) this.networkRestarts++;
      else this.restarts++;
      const delay = network ? Math.min(4000, 500 * this.networkRestarts) : 150;
      const run = this.run;
      this.restartTimer = this.timers.set(() => {
        this.restartTimer = null;
        if (run === this.run && !this.finishing && this.status !== "idle") this.open();
      }, delay);
      return;
    }
    // Out of restarts: submit what we have, or report that nothing was heard.
    if (this.finalText) {
      this.complete();
      return;
    }
    this.clearTimers();
    this.setStatus("idle");
    this.opts.onError?.(
      network
        ? { code: "network", message: "Speech recognition lost its connection. Tap the microphone to try again, or type your answer.", recoverable: true }
        : { code: "no-speech", message: "We didn't hear anything. Tap the microphone when you're ready to answer.", recoverable: true },
    );
  }

  private armSilence() {
    if (this.silenceTimer) this.timers.clear(this.silenceTimer);
    const run = this.run;
    this.silenceTimer = this.timers.set(() => {
      this.silenceTimer = null;
      if (run === this.run && !this.finishing && this.hasText()) this.beginFinish();
    }, this.opts.silenceMs);
  }

  private beginFinish() {
    this.finishing = true;
    this.setStatus("finishing");
    if (this.silenceTimer) {
      this.timers.clear(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.restartTimer) {
      // Between browser restarts: nothing is listening, complete right away.
      this.timers.clear(this.restartTimer);
      this.restartTimer = null;
      this.complete();
      return;
    }
    const run = this.run;
    this.finishTimer = this.timers.set(() => {
      if (run === this.run) this.complete();
    }, this.opts.finishTimeoutMs ?? 6000);
    try {
      this.rec?.stop(); // flushes the pending interim into a final result, then `end`
    } catch {
      this.complete();
    }
  }

  private complete() {
    if (this.status === "idle") return;
    // Finish timeout with the final still pending: the last interim is the best transcript we have.
    const text = appendSegment(this.finalText, this.interim);
    if (!text && !this.manualFinish && this.restarts < (this.opts.maxRestarts ?? 40)) {
      // Nothing usable was recognised (a cough, background noise). Keep listening for the
      // answer instead of interrupting the candidate with an error.
      this.restarts++;
      const old = this.rec;
      this.run++;
      this.rec = null;
      if (old) {
        old.onresult = old.onerror = old.onend = old.onstart = null;
        try {
          old.abort();
        } catch {
          /* already ended */
        }
      }
      this.clearTimers();
      this.finishing = false;
      this.interim = "";
      this.committed = "";
      this.segments.clear();
      this.setStatus("listening");
      this.open();
      return;
    }
    const rec = this.rec;
    this.run++; // ignore anything the old instance still emits
    this.rec = null;
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = rec.onstart = null;
      try {
        rec.abort();
      } catch {
        /* already ended */
      }
    }
    this.clearTimers();
    this.finishing = false;
    this.interim = "";
    this.setStatus("idle");
    if (text) this.opts.onComplete?.(text);
    else this.opts.onError?.({ code: "no-speech", message: "No speech was detected. Speak a little louder or closer to the microphone, then try again.", recoverable: true });
  }

  private fail(err: CaptureError) {
    this.clearTimers();
    this.setStatus("idle");
    this.opts.onError?.(err);
  }

  private clearTimers() {
    for (const t of [this.silenceTimer, this.finishTimer, this.restartTimer]) if (t) this.timers.clear(t);
    this.silenceTimer = this.finishTimer = this.restartTimer = null;
  }

  private setStatus(s: CaptureStatus) {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }
}

/** Browser SpeechRecognition constructor, if available. */
export function browserRecognitionFactory(): (() => SpeechRecognitionLike | null) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return Ctor ? () => new Ctor() : null;
}
