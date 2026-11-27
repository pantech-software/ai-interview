/**
 * Framework-free controller for interviewer voice playback.
 *
 * - Only one clip plays at a time; a newer play() cancels any earlier one.
 * - stop() interrupts immediately (interrupt button, speech recognition start, unmount).
 * - Failures (TTS unavailable, autoplay blocked, decode error) never throw; they
 *   resolve with { ok: false } so the UI can fall back to text.
 */

export type PlaybackState = "idle" | "loading" | "playing" | "error";

export interface AudioLike {
  play(): Promise<void> | void;
  pause(): void;
  src: string;
  onended: ((ev: Event) => unknown) | null;
  onerror: OnErrorEventHandler | ((ev: unknown) => unknown) | null;
}

export interface VoicePlaybackDeps {
  /** Resolves to audio bytes for a stored interviewer message. */
  fetchAudio: (messageId: string, signal: AbortSignal) => Promise<Blob>;
  createAudio?: (url: string) => AudioLike;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  /** Called once per created audio element (e.g. to attach a Web Audio analyser for the waveform). */
  onAudioCreated?: (audio: AudioLike) => void;
  /** Give up on fetching audio after this long (default 65 s: two backend attempts of 30 s each). */
  fetchTimeoutMs?: number;
}

const DEFAULT_FETCH_TIMEOUT_MS = 65_000;

export interface PlayResult {
  ok: boolean;
  /**
   * autoplay_blocked: the browser refused to start audio without a user gesture
   * (NotAllowedError). The caller should offer a "tap to play" control, not report a failure.
   */
  reason?: "cancelled" | "fetch_failed" | "play_failed" | "autoplay_blocked";
  /** Error from the fetch (e.g. the API's TTS_UNAVAILABLE explanation), when reason is fetch_failed. */
  error?: unknown;
}

type Listener = (state: PlaybackState, messageId: string | null) => void;

export class VoicePlayback {
  private generation = 0;
  private audio: AudioLike | null = null;
  private url: string | null = null;
  private abort: AbortController | null = null;
  private listeners = new Set<Listener>();
  private _state: PlaybackState = "idle";
  private _messageId: string | null = null;

  constructor(private readonly deps: VoicePlaybackDeps) {}

  get state(): PlaybackState {
    return this._state;
  }

  get messageId(): string | null {
    return this._messageId;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(state: PlaybackState, messageId: string | null) {
    this._state = state;
    this._messageId = messageId;
    for (const l of this.listeners) l(state, messageId);
  }

  private release() {
    this.abort?.abort();
    this.abort = null;
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      try {
        this.audio.pause();
      } catch {
        /* ignore */
      }
      this.audio = null;
    }
    if (this.url) {
      (this.deps.revokeObjectURL ?? URL.revokeObjectURL)(this.url);
      this.url = null;
    }
  }

  /** Stops any current playback or pending fetch. */
  stop(): void {
    this.generation++;
    this.release();
    if (this._state !== "idle") this.setState("idle", null);
  }

  async play(messageId: string): Promise<PlayResult> {
    this.stop();
    const gen = this.generation;
    const abort = new AbortController();
    this.abort = abort;
    this.setState("loading", messageId);

    let blob: Blob;
    // Upper bound on waiting for audio, so a hung request never keeps the microphone closed.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, this.deps.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
    try {
      blob = await this.deps.fetchAudio(messageId, abort.signal);
      if (blob.size === 0) throw new Error("The interviewer audio was empty.");
    } catch (error) {
      if (gen !== this.generation) return { ok: false, reason: "cancelled" };
      this.release();
      this.setState("error", messageId);
      return { ok: false, reason: "fetch_failed", error: timedOut ? new Error("The interviewer audio took too long to load.") : error };
    } finally {
      clearTimeout(timer);
    }
    if (gen !== this.generation) return { ok: false, reason: "cancelled" };

    const url = (this.deps.createObjectURL ?? URL.createObjectURL)(blob);
    const audio = (this.deps.createAudio ?? ((u: string) => new Audio(u)))(url);
    this.url = url;
    this.audio = audio;
    try {
      this.deps.onAudioCreated?.(audio);
    } catch {
      /* visualisation is best effort */
    }

    return new Promise<PlayResult>((resolve) => {
      let settled = false;
      const finish = (result: PlayResult, next: PlaybackState) => {
        if (settled) return;
        settled = true;
        if (gen === this.generation) {
          this.release();
          this.setState(next, next === "idle" ? null : messageId);
        }
        resolve(result);
      };
      audio.onended = () => finish({ ok: true }, "idle");
      audio.onerror = () => finish({ ok: false, reason: "play_failed" }, "error");
      // Resolve "cancelled" if stop()/play() supersedes us while audio is playing.
      const unsub = this.subscribe(() => {
        if (gen !== this.generation) {
          unsub();
          if (!settled) {
            settled = true;
            resolve({ ok: false, reason: "cancelled" });
          }
        }
      });
      this.setState("playing", messageId);
      try {
        const p = audio.play();
        if (p && typeof (p as Promise<void>).catch === "function") {
          (p as Promise<void>).catch((err: unknown) =>
            finish(
              { ok: false, reason: (err as { name?: string } | null)?.name === "NotAllowedError" ? "autoplay_blocked" : "play_failed" },
              "error",
            ),
          );
        }
      } catch {
        finish({ ok: false, reason: "play_failed" }, "error");
      }
    });
  }

  dispose(): void {
    this.stop();
    this.listeners.clear();
  }
}

/**
 * Duplicate-audio prevention for autoplay: each interviewer message is auto-played at most
 * once per session view, no matter how many times React re-renders, the socket re-delivers
 * the message, or the REST response and the socket push both arrive.
 */
export class AutoplayGuard {
  private readonly played = new Set<string>();

  /** Marks messages as already seen (e.g. history present when the page loads). */
  seed(messageIds: Iterable<string>): void {
    for (const id of messageIds) this.played.add(id);
  }

  /** Returns true exactly once per message id. */
  claim(messageId: string): boolean {
    if (this.played.has(messageId)) return false;
    this.played.add(messageId);
    return true;
  }

  has(messageId: string): boolean {
    return this.played.has(messageId);
  }
}
