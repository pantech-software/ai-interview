import type { SpeechRecognitionEventLike, SpeechRecognitionLike } from "@/lib/speechCapture";

/**
 * Scriptable stand-in for the browser SpeechRecognition object. Tests drive it with
 * `results([...])`, `error("no-speech")` and `end()`, mimicking Chrome's event order.
 */
export class FakeRecognition implements SpeechRecognitionLike {
  static instances: FakeRecognition[] = [];
  lang = "";
  continuous = false;
  interimResults = false;
  started = false;
  stopped = false;
  aborted = false;
  /** Text the engine finalises when stop() is called (flushes the pending interim). */
  flushOnStop: string | null = null;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  onstart: (() => void) | null = null;
  private list: { transcript: string; isFinal: boolean }[] = [];

  constructor() {
    FakeRecognition.instances.push(this);
  }
  static reset() {
    FakeRecognition.instances = [];
  }
  static get last() {
    return FakeRecognition.instances.at(-1)!;
  }

  start() {
    this.started = true;
    this.onstart?.();
  }
  stop() {
    this.stopped = true;
    if (this.flushOnStop !== null) {
      const interimAt = this.list.findIndex((r) => !r.isFinal);
      const idx = interimAt >= 0 ? interimAt : this.list.length;
      this.list[idx] = { transcript: this.flushOnStop, isFinal: true };
      this.emit();
    }
    this.end();
  }
  abort() {
    this.aborted = true;
  }

  /** Replaces the full result list (like Chrome's cumulative `results`) and fires `result`. */
  results(list: { transcript: string; isFinal: boolean }[]) {
    this.list = list;
    this.emit();
  }
  error(code: string) {
    this.onerror?.({ error: code });
  }
  end() {
    this.onend?.();
  }

  private emit() {
    const results: SpeechRecognitionEventLike["results"] = { length: this.list.length };
    this.list.forEach((r, i) => {
      results[i] = { isFinal: r.isFinal, length: 1, 0: { transcript: r.transcript } };
    });
    this.onresult?.({ resultIndex: 0, results });
  }
}

export const final = (transcript: string) => ({ transcript, isFinal: true });
export const interim = (transcript: string) => ({ transcript, isFinal: false });
