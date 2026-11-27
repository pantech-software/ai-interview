import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRecognition, final, interim } from "@/test/fakeSpeech";
import { SpeechCapture, appendSegment, type CaptureError } from "./speechCapture";

function setup(over: Partial<ConstructorParameters<typeof SpeechCapture>[0]> = {}) {
  const completed: string[] = [];
  const errors: CaptureError[] = [];
  const statuses: string[] = [];
  const cap = new SpeechCapture({
    createRecognition: () => new FakeRecognition(),
    lang: "en",
    silenceMs: 1500,
    onComplete: (t) => completed.push(t),
    onError: (e) => errors.push(e),
    onStatus: (s) => statuses.push(s),
    ...over,
  });
  return { cap, completed, errors, statuses };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeRecognition.reset();
});
afterEach(() => vi.useRealTimers());

describe("appendSegment", () => {
  it("appends, and tolerates cumulative and repeated finals", () => {
    expect(appendSegment("", "hello")).toBe("hello");
    expect(appendSegment("hello", "world")).toBe("hello world");
    expect(appendSegment("hello", "Hello world")).toBe("Hello world"); // Android cumulative
    expect(appendSegment("hello world", "world")).toBe("hello world"); // re-sent phrase
  });
});

describe("SpeechCapture", () => {
  it("submits the final transcript once after the silence debounce", () => {
    const { cap, completed, statuses } = setup();
    expect(cap.start()).toBe(true);
    const rec = FakeRecognition.last;
    expect(rec.continuous && rec.interimResults).toBe(true);
    rec.results([interim("raft uses")]);
    rec.results([final("Raft uses randomized timeouts.")]);
    vi.advanceTimersByTime(1499);
    expect(completed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(rec.stopped).toBe(true);
    expect(completed).toEqual(["Raft uses randomized timeouts."]);
    expect(statuses).toEqual(["starting", "listening", "speaking", "finishing", "idle"]);
    vi.advanceTimersByTime(10_000);
    expect(completed).toHaveLength(1);
  });

  it("does not submit during a natural pause shorter than the debounce", () => {
    const { cap, completed } = setup();
    cap.start();
    const rec = FakeRecognition.last;
    rec.results([final("First,")]);
    vi.advanceTimersByTime(1200); // pause to think
    rec.results([final("First,"), interim("the leader")]);
    vi.advanceTimersByTime(1200);
    rec.results([final("First,"), final("the leader sends heartbeats.")]);
    vi.advanceTimersByTime(1499);
    expect(completed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(completed).toEqual(["First, the leader sends heartbeats."]);
  });

  it("uses the engine's final on stop, or its last transcript once the session has ended", () => {
    const flushed = setup();
    flushed.cap.start();
    let rec = FakeRecognition.last;
    rec.flushOnStop = "yes I agree";
    rec.results([interim("yes I agr")]);
    vi.advanceTimersByTime(1500);
    expect(flushed.completed).toEqual(["yes I agree"]);

    // Mobile engines sometimes end the session without marking the last phrase final.
    const ended = setup();
    ended.cap.start();
    rec = FakeRecognition.last;
    rec.results([interim("I would use Redux")]);
    vi.advanceTimersByTime(1500);
    expect(ended.completed).toEqual(["I would use Redux"]);
    expect(ended.errors).toEqual([]);
  });

  it("waits for a slow final result after stop() instead of reporting no speech", () => {
    class SlowFinal extends FakeRecognition {
      override stop() {
        this.stopped = true; // the server-side final arrives later
      }
    }
    const { cap, completed, errors } = setup({ createRecognition: () => new SlowFinal() });
    cap.start();
    const rec = FakeRecognition.last;
    rec.results([interim("we cache the user")]);
    vi.advanceTimersByTime(1500);
    expect(rec.stopped).toBe(true);
    vi.advanceTimersByTime(4000); // 4 s later (the old code gave up after 2.5 s)
    rec.results([final("We cache the user profile in memory.")]);
    rec.end();
    expect(completed).toEqual(["We cache the user profile in memory."]);
    expect(errors).toEqual([]);
  });

  it("keeps listening (no error) when nothing usable was recognised, and rejects empty transcripts", () => {
    const { cap, completed, errors, statuses } = setup();
    cap.start();
    const rec = FakeRecognition.last;
    rec.flushOnStop = ""; // the engine retracts the noise it briefly heard
    rec.results([interim("hm")]);
    vi.advanceTimersByTime(1500);
    expect(completed).toEqual([]);
    expect(errors).toEqual([]);
    expect(cap.active).toBe(true);
    expect(statuses.at(-1)).toBe("listening");
    expect(FakeRecognition.instances).toHaveLength(2); // listening again for the real answer
    FakeRecognition.last.results([final("Here is my answer.")]);
    vi.advanceTimersByTime(1500);
    expect(completed).toEqual(["Here is my answer."]);
  });

  it("reports 'no speech' only when the candidate presses I'm done with nothing said", () => {
    const { cap, completed, errors } = setup();
    cap.start();
    cap.finish();
    expect(completed).toEqual([]);
    expect(errors[0]).toMatchObject({ code: "no-speech", recoverable: true });
  });

  it("ignores duplicate result events", () => {
    const { cap, completed } = setup();
    cap.start();
    const rec = FakeRecognition.last;
    rec.results([final("Use idempotency keys.")]);
    rec.results([final("Use idempotency keys.")]);
    rec.results([final("Use idempotency keys."), final("Use idempotency keys.")]); // re-sent phrase
    vi.advanceTimersByTime(1500);
    expect(completed).toEqual(["Use idempotency keys."]);
  });

  it("finishes immediately on 'Finish speaking'", () => {
    const { cap, completed } = setup();
    cap.start();
    FakeRecognition.last.results([final("Short answer.")]);
    cap.finish();
    expect(completed).toEqual(["Short answer."]);
  });

  it("keeps the text and keeps listening when the browser ends recognition on its own", () => {
    const { cap, completed } = setup();
    cap.start();
    FakeRecognition.last.results([final("Part one.")]);
    FakeRecognition.last.end(); // Chrome stopped after a pause
    vi.advanceTimersByTime(150);
    expect(FakeRecognition.instances).toHaveLength(2);
    FakeRecognition.last.results([final("Part two.")]);
    vi.advanceTimersByTime(1500);
    expect(completed).toEqual(["Part one. Part two."]);
  });

  it("recovers from a network error without losing captured text", () => {
    const { cap, completed, errors } = setup();
    cap.start();
    FakeRecognition.last.results([final("Before the drop.")]);
    FakeRecognition.last.error("network");
    FakeRecognition.last.end();
    vi.advanceTimersByTime(500);
    expect(FakeRecognition.instances).toHaveLength(2);
    FakeRecognition.last.results([final("After it.")]);
    vi.advanceTimersByTime(1500);
    expect(errors).toEqual([]);
    expect(completed).toEqual(["Before the drop. After it."]);
  });

  it("restarts on no-speech a bounded number of times, then asks the user to tap", () => {
    const { cap, completed, errors } = setup({ maxRestarts: 2 });
    cap.start();
    for (let i = 0; i < 3; i++) {
      FakeRecognition.last.error("no-speech");
      FakeRecognition.last.end();
      vi.advanceTimersByTime(200);
    }
    expect(FakeRecognition.instances).toHaveLength(3);
    expect(completed).toEqual([]);
    expect(errors).toEqual([expect.objectContaining({ code: "no-speech", recoverable: true })]);
    expect(cap.active).toBe(false);
  });

  it("reports microphone permission denial once, as non-recoverable, without restarting", () => {
    const { cap, errors } = setup();
    cap.start();
    FakeRecognition.last.error("not-allowed");
    FakeRecognition.last.end();
    vi.advanceTimersByTime(5000);
    expect(errors).toEqual([expect.objectContaining({ code: "permission-denied", recoverable: false })]);
    expect(FakeRecognition.instances).toHaveLength(1);
    expect(cap.active).toBe(false);
  });

  it("allows only one microphone session, and cancel() discards without callbacks", () => {
    const { cap, completed, errors } = setup();
    expect(cap.start()).toBe(true);
    expect(cap.start()).toBe(false);
    expect(FakeRecognition.instances).toHaveLength(1);
    FakeRecognition.last.results([final("discard me")]);
    cap.cancel();
    expect(FakeRecognition.last.aborted).toBe(true);
    vi.advanceTimersByTime(5000);
    FakeRecognition.last.end(); // late event from the aborted instance
    expect(completed).toEqual([]);
    expect(errors).toEqual([]);
    expect(cap.start()).toBe(true);
  });

  it("reports unsupported browsers", () => {
    const { cap, errors } = setup({ createRecognition: () => null });
    expect(cap.start()).toBe(false);
    expect(errors[0]).toMatchObject({ code: "unsupported", recoverable: false });
  });
});
