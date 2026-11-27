/**
 * Audio level metering for the live-interview waveform.
 *
 * `AudioMeter` owns one AudioContext and at most one active source (the interviewer's TTS
 * <audio> element or the candidate's microphone stream). The waveform component polls
 * `bars()` from requestAnimationFrame, so React does not re-render per frame.
 * Everything here is best effort: when Web Audio is unavailable the waveform falls back to
 * a synthetic animation.
 */

/** Reduces frequency-bin magnitudes (0–255) to `count` normalised bar heights (0–1). */
export function computeBars(freq: ArrayLike<number>, count: number): number[] {
  if (count <= 0) return [];
  const out = new Array<number>(count).fill(0);
  // Speech energy sits in the lower bins; use the lower ~70% of the spectrum.
  const usable = Math.max(count, Math.floor(freq.length * 0.7));
  const per = usable / count;
  for (let b = 0; b < count; b++) {
    const start = Math.floor(b * per);
    const end = Math.max(start + 1, Math.floor((b + 1) * per));
    let sum = 0;
    let n = 0;
    for (let i = start; i < end && i < freq.length; i++) {
      sum += freq[i] ?? 0;
      n++;
    }
    out[b] = n ? Math.min(1, sum / n / 255) : 0;
  }
  return out;
}

/** Synthetic bar heights for when no analyser is available. `t` is time in ms. */
export function syntheticBars(count: number, t: number, active: boolean): number[] {
  return Array.from({ length: count }, (_, i) => {
    if (!active) return 0.08;
    const v = 0.35 + 0.3 * Math.sin(t / 180 + i * 0.7) + 0.2 * Math.sin(t / 95 + i * 1.9);
    return Math.max(0.08, Math.min(1, v));
  });
}

type AnyAudioContext = AudioContext;

export class AudioMeter {
  private ctx: AnyAudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: AudioNode | null = null;
  private data: Uint8Array<ArrayBuffer> | null = null;
  private stream: MediaStream | null = null;
  private kind: "element" | "mic" | null = null;
  private readonly elementSources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();

  private context(): AnyAudioContext | null {
    if (this.ctx) return this.ctx;
    if (typeof window === "undefined") return null;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor();
    } catch {
      return null;
    }
    return this.ctx;
  }

  private connect(source: AudioNode, toSpeakers: boolean) {
    const ctx = this.ctx!;
    this.disconnectSource();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.75;
    source.connect(analyser);
    // Element audio must still reach the speakers once routed through Web Audio.
    if (toSpeakers) analyser.connect(ctx.destination);
    this.source = source;
    this.analyser = analyser;
    this.data = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    void ctx.resume?.().catch(() => undefined);
  }

  /**
   * Call from a user gesture (the "Start voice interview" click): resumes the AudioContext so
   * the interviewer's audio can be metered and played without autoplay restrictions.
   */
  async unlock(): Promise<void> {
    const ctx = this.context();
    try {
      await ctx?.resume?.();
    } catch {
      /* best effort: element playback does not depend on the context */
    }
  }

  /** Meters an <audio> element (interviewer voice). */
  attachElement(el: HTMLMediaElement): void {
    const ctx = this.context();
    if (!ctx) return;
    // Routing an element through a suspended context would silence it (autoplay policy).
    // Only meter when the context is already running; otherwise let it play directly.
    if (ctx.state !== "running") {
      void ctx.resume?.().catch(() => undefined);
      return;
    }
    try {
      let src = this.elementSources.get(el);
      if (!src) {
        src = ctx.createMediaElementSource(el);
        this.elementSources.set(el, src);
      }
      this.connect(src, true);
      this.kind = "element";
    } catch {
      /* best effort */
    }
  }

  /** Meters the microphone while the candidate speaks. Resolves false if unavailable. */
  async attachMicrophone(): Promise<boolean> {
    const ctx = this.context();
    if (!ctx || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.stopStream();
      this.stream = stream;
      this.connect(ctx.createMediaStreamSource(stream), false);
      this.kind = "mic";
      return true;
    } catch {
      return false;
    }
  }

  private stopStream() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private disconnectSource() {
    try {
      this.source?.disconnect();
      this.analyser?.disconnect();
    } catch {
      /* ignore */
    }
    this.source = null;
    this.analyser = null;
    this.data = null;
  }

  /** Stops metering (and releases the microphone). With `kind`, only if that source is active. */
  detach(kind?: "element" | "mic"): void {
    if (kind && this.kind !== kind) return;
    this.disconnectSource();
    this.stopStream();
    this.kind = null;
  }

  get hasSource(): boolean {
    return this.analyser !== null;
  }

  /** Current bar heights, or null when nothing is being metered. */
  bars(count: number): number[] | null {
    if (!this.analyser || !this.data) return null;
    this.analyser.getByteFrequencyData(this.data);
    return computeBars(this.data, count);
  }

  dispose(): void {
    this.detach();
    void this.ctx?.close?.().catch(() => undefined);
    this.ctx = null;
  }
}
