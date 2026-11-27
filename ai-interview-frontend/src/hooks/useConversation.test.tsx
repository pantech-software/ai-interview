import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/apiClient";
import type { SubmitOutcome } from "@/lib/answerSubmission";
import type { InputMode, Message, Session } from "@/lib/types";
import { VoicePlayback, type AudioLike } from "@/lib/voicePlayback";
import { useInterviewStore } from "@/stores/interview";
import { FakeRecognition, final, interim } from "@/test/fakeSpeech";
import { HARD_TIMEOUT_MS, SLOW_NOTICE_MS, useConversation, type UseConversationArgs } from "./useConversation";

const SID = "s1";

class FakeAudio implements AudioLike {
  static all: FakeAudio[] = [];
  src: string;
  onended: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: unknown) => unknown) | null = null;
  paused = false;
  constructor(url: string, private readonly blockAutoplay = false) {
    this.src = url;
    FakeAudio.all.push(this);
  }
  play() {
    if (this.blockAutoplay) return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  end() {
    this.onended?.(new Event("ended"));
  }
}

const q = (id: string, seq: number, over: Partial<Message> = {}): Message =>
  ({ id, seq, role: "interviewer", kind: "question", content: `Question ${id}?`, questionNumber: seq, ...over }) as Message;
const session = (over: Partial<Session> = {}): Session =>
  ({ id: SID, status: "in_progress", processing: false, pendingQuestionMessageId: null, ...over }) as Session;

interface World {
  controller: VoicePlayback;
  submitted: { mode: InputMode; content: string }[];
  ttsCalls: string[];
  voiceFailures: string[];
  refetch: ReturnType<typeof vi.fn<() => void>>;
  submit: ReturnType<typeof vi.fn<(mode: InputMode) => Promise<SubmitOutcome>>>;
}

function makeWorld(opts: { blockAutoplay?: () => boolean; ttsFails?: boolean } = {}): World {
  const ttsCalls: string[] = [];
  const world: World = {
    ttsCalls,
    submitted: [],
    voiceFailures: [],
    refetch: vi.fn<() => void>(),
    submit: vi.fn<(mode: InputMode) => Promise<SubmitOutcome>>(),
    controller: new VoicePlayback({
      fetchAudio: async (mid) => {
        ttsCalls.push(mid);
        if (opts.ttsFails) throw new ApiError({ status: 503, code: "TTS_UNAVAILABLE", message: "Gemini TTS rate limit or quota reached.", retryable: false });
        return new Blob(["mp3"]);
      },
      createAudio: (url) => new FakeAudio(url, opts.blockAutoplay?.() ?? false),
      createObjectURL: () => "blob:x",
      revokeObjectURL: () => {},
    }),
  };
  world.submit.mockImplementation(async (mode: InputMode): Promise<SubmitOutcome> => {
    const store = useInterviewStore.getState();
    world.submitted.push({ mode, content: store.getDraft(SID).content });
    store.completeAttempt(SID);
    return { kind: "success", response: {} as never };
  });
  return world;
}

function argsFor(world: World, over: Partial<UseConversationArgs>): UseConversationArgs {
  return {
    id: SID,
    loaded: true,
    session: session(),
    messages: [],
    currentQuestion: null,
    latestInterviewer: null,
    pendingAnswer: null,
    finished: false,
    starting: false,
    serverProcessing: false,
    stage: "idle",
    ready: true,
    voiceOut: true,
    autoSubmit: true,
    lang: "en",
    silenceMs: 1500,
    controller: world.controller,
    submitAnswer: world.submit,
    retryPending: async () => {},
    refetch: world.refetch,
    onVoiceFailure: (m) => world.voiceFailures.push(m),
    ...over,
  };
}

/** Server state after the interviewer asked `msgs.at(-1)`. */
function asked(msgs: Message[], extra: Partial<UseConversationArgs> = {}): Partial<UseConversationArgs> {
  const last = msgs.at(-1)!;
  const closing = last.kind === "closing";
  return {
    messages: msgs,
    latestInterviewer: last,
    currentQuestion: closing ? null : last,
    finished: closing,
    session: session({ status: closing ? "completed" : "in_progress", pendingQuestionMessageId: closing ? null : last.id }),
    ...extra,
  };
}

const flush = () => act(async () => {
  await vi.advanceTimersByTimeAsync(0);
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeRecognition.reset();
  FakeAudio.all = [];
  (window as unknown as { webkitSpeechRecognition: unknown }).webkitSpeechRecognition = FakeRecognition;
  useInterviewStore.setState({ drafts: {}, inputMode: "text" });
});
afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
});

describe("hands-free voice interview", () => {
  it("runs the full automatic cycle: speak â†’ listen â†’ silence â†’ submit once â†’ next question â†’ complete", async () => {
    const w = makeWorld();
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }), starting: true }),
    });
    expect(result.current.phase).toBe("AI_THINKING");

    // 1-2. Greeting + first question arrives and is spoken. The mic is off while the AI speaks.
    const q1 = q("q1", 1);
    rerender(argsFor(w, asked([q1])));
    await flush();
    expect(result.current.phase).toBe("AI_SPEAKING");
    expect(w.ttsCalls).toEqual(["q1"]);
    expect(FakeRecognition.instances).toHaveLength(0);

    // 3. Audio ends â†’ the microphone opens automatically.
    act(() => FakeAudio.all.at(-1)!.end());
    await flush();
    expect(result.current.phase).toBe("LISTENING");
    expect(FakeRecognition.instances).toHaveLength(1);

    // 4-5. Candidate speaks; the live transcript updates.
    act(() => FakeRecognition.last.results([interim("I would use")]));
    expect(result.current.phase).toBe("USER_SPEAKING");
    expect(result.current.capture.transcript.interim).toBe("I would use");
    act(() => FakeRecognition.last.results([final("I would use Raft for consensus.")]));

    // 6-7. Silence â†’ automatic submission, exactly once, as a spoken answer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(w.submitted).toEqual([{ mode: "voice", content: "I would use Raft for consensus." }]);
    expect(result.current.phase).toBe("PROCESSING_ANSWER");

    // 8-11. The backend's next question arrives, is spoken, then the mic re-opens.
    const q2 = q("q2", 3, { kind: "follow_up" });
    rerender(argsFor(w, asked([q1, q2])));
    await flush();
    expect(result.current.phase).toBe("AI_SPEAKING");
    act(() => FakeAudio.all.at(-1)!.end());
    await flush();
    expect(result.current.phase).toBe("LISTENING");
    expect(FakeRecognition.instances).toHaveLength(2);

    // Manual "Finish speaking" submits immediately.
    act(() => FakeRecognition.last.results([final("Because it is simpler to reason about.")]));
    await act(async () => {
      result.current.finishSpeaking();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(w.submitted).toHaveLength(2);
    expect(w.submitted[1]!.content).toBe("Because it is simpler to reason about.");

    // 12. Closing message at the limit: spoken, then COMPLETED; the mic never re-opens.
    const closing = q("c", 5, { kind: "closing", questionNumber: null });
    rerender(argsFor(w, asked([q1, q2, closing])));
    await flush();
    act(() => FakeAudio.all.at(-1)!.end());
    await flush();
    expect(result.current.phase).toBe("COMPLETED");
    expect(FakeRecognition.instances).toHaveLength(2);
    expect(w.submit).toHaveBeenCalledTimes(2);
  });

  it("never submits the same answer twice, even with duplicate or late speech events", async () => {
    const w = makeWorld();
    let resolve!: (o: SubmitOutcome) => void;
    w.submit.mockImplementation(async (mode: InputMode) => {
      w.submitted.push({ mode, content: useInterviewStore.getState().getDraft(SID).content });
      return new Promise<SubmitOutcome>((r) => (resolve = r));
    });
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }) }),
    });
    rerender(argsFor(w, asked([q1], { voiceOut: false })));
    await flush();
    const rec = FakeRecognition.last;
    act(() => {
      rec.results([final("Answer.")]);
      rec.results([final("Answer.")]);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    // Late events from the finished recognition instance, a manual send and Finish speaking.
    act(() => {
      rec.results([final("Answer."), final("again")]);
      rec.end();
    });
    await act(async () => {
      void result.current.send("voice");
      result.current.finishSpeaking();
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(w.submit).toHaveBeenCalledTimes(1);
    expect(w.submitted[0]!.content).toBe("Answer.");
    await act(async () => resolve({ kind: "success", response: {} as never }));
  });

  it("handles browser autoplay blocking with a tap, without opening the mic first", async () => {
    let block = true;
    const w = makeWorld({ blockAutoplay: () => block });
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }) }),
    });
    rerender(argsFor(w, asked([q1])));
    await flush();
    expect(result.current.phase).toBe("LISTENING");
    expect(result.current.paused).toBe("autoplay");
    expect(FakeRecognition.instances).toHaveLength(0);

    block = false; // the tap is a user gesture
    act(() => result.current.replay());
    await flush();
    expect(result.current.phase).toBe("AI_SPEAKING");
    act(() => FakeAudio.all.at(-1)!.end());
    await flush();
    expect(result.current.phase).toBe("LISTENING");
    expect(FakeRecognition.instances).toHaveLength(1);
  });

  it("continues in text + listening when Gemini TTS fails, and reports why", async () => {
    const w = makeWorld({ ttsFails: true });
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }) }),
    });
    rerender(argsFor(w, asked([q1])));
    await flush();
    expect(w.voiceFailures).toEqual(["Gemini TTS rate limit or quota reached."]);
    expect(result.current.phase).toBe("LISTENING");
    expect(FakeRecognition.instances).toHaveLength(1);
  });

  it("stops listening on microphone permission denial and keeps text input working", async () => {
    const w = makeWorld();
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }) }),
    });
    rerender(argsFor(w, asked([q1], { voiceOut: false })));
    await flush();
    act(() => {
      FakeRecognition.last.error("not-allowed");
      FakeRecognition.last.end();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(result.current.paused).toBe("user");
    expect(result.current.notice).toMatch(/Microphone access was denied/);
    expect(FakeRecognition.instances).toHaveLength(1); // no restart loop

    useInterviewStore.getState().setDraftContent(SID, "Typed answer");
    await act(async () => {
      await result.current.send("text");
    });
    expect(w.submitted).toEqual([{ mode: "text", content: "Typed answer" }]);
  });

  it("recovers from a retryable failure with the same answer and an automatic retry on network loss", async () => {
    const w = makeWorld();
    const net = new ApiError({ status: 0, code: "NETWORK_ERROR", message: "Unable to reach the server.", retryable: true });
    w.submit
      .mockImplementationOnce(async () => ({ kind: "retryable", error: net }) as SubmitOutcome)
      .mockImplementationOnce(async (mode: InputMode) => {
        w.submitted.push({ mode, content: useInterviewStore.getState().getDraft(SID).content });
        return { kind: "success", response: {} as never } as SubmitOutcome;
      });
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }) }),
    });
    rerender(argsFor(w, asked([q1], { voiceOut: false })));
    await flush();
    act(() => FakeRecognition.last.results([final("My saved answer.")]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(result.current.phase).toBe("ERROR");
    expect(result.current.error?.action).toBe("retry_submit");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(w.submit).toHaveBeenCalledTimes(2);
    expect(w.submitted).toEqual([{ mode: "voice", content: "My saved answer." }]);
    expect(result.current.phase).toBe("PROCESSING_ANSWER");
  });

  it("never waits forever: slow notice, resync, then a recoverable error", async () => {
    const w = makeWorld();
    w.submit.mockImplementation(() => new Promise(() => {}));
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }) }),
    });
    rerender(argsFor(w, asked([q1], { voiceOut: false })));
    await flush();
    act(() => FakeRecognition.last.results([final("An answer.")]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(result.current.phase).toBe("PROCESSING_ANSWER");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SLOW_NOTICE_MS);
    });
    expect(result.current.slow).toBe(true);
    expect(w.refetch).toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HARD_TIMEOUT_MS);
    });
    expect(result.current.phase).toBe("ERROR");
    expect(result.current.error?.action).toBe("resync");
  });

  it("after a reload, waits for the start gesture, then speaks the open question and listens", async () => {
    const w = makeWorld();
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, asked([q1], { ready: false })),
    });
    await flush();
    // Nothing is spoken and the microphone stays off before the user interacts.
    expect(result.current.phase).toBe("INITIALIZING");
    expect(w.ttsCalls).toEqual([]);
    expect(FakeRecognition.instances).toHaveLength(0);

    rerender(argsFor(w, asked([q1], { ready: true })));
    await flush();
    expect(result.current.phase).toBe("AI_SPEAKING");
    expect(w.ttsCalls).toEqual(["q1"]);
    act(() => FakeAudio.all.at(-1)!.end());
    await flush();
    expect(result.current.phase).toBe("LISTENING");
    expect(FakeRecognition.instances).toHaveLength(1);
  });

  it("'Retry voice' really requests audio again after a failure", async () => {
    const w = makeWorld({ ttsFails: true });
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }) }),
    });
    rerender(argsFor(w, asked([q1])));
    await flush();
    expect(w.ttsCalls).toEqual(["q1"]);
    expect(result.current.phase).toBe("LISTENING");
    // Status now reports voice unavailable (voiceOut false) â€” the retry still calls TTS.
    rerender(argsFor(w, asked([q1], { voiceOut: false })));
    act(() => result.current.replay());
    await flush();
    expect(w.ttsCalls).toEqual(["q1", "q1"]);
    expect(w.voiceFailures).toHaveLength(2);
    // The microphone was closed while retrying the voice, then re-opened.
    expect(result.current.phase).toBe("LISTENING");
    expect(FakeRecognition.instances).toHaveLength(2);
  });

  it("text mode: no microphone, no automatic speech, typed answers are sent with Send", async () => {
    const w = makeWorld();
    const q1 = q("q1", 1);
    const { result, rerender } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, { session: session({ status: "created" }), autoSubmit: false, voiceOut: false }),
    });
    rerender(argsFor(w, asked([q1], { autoSubmit: false, voiceOut: false })));
    await flush();
    expect(result.current.phase).toBe("LISTENING");
    expect(w.ttsCalls).toEqual([]);
    expect(FakeRecognition.instances).toHaveLength(0);
    useInterviewStore.getState().setDraftContent(SID, "My typed answer");
    await act(async () => {
      await result.current.send("text");
      await result.current.send("text"); // double click
    });
    expect(w.submitted).toEqual([{ mode: "text", content: "My typed answer" }]);
  });

  it("shows a saved-but-unanswered answer as a retry instead of an endless spinner", async () => {
    const w = makeWorld();
    const q1 = q("q1", 1);
    const pending = { id: "a1", seq: 2, role: "candidate", kind: "answer", content: "x" } as Message;
    const { result } = renderHook((p: UseConversationArgs) => useConversation(p), {
      initialProps: argsFor(w, asked([q1], { pendingAnswer: pending })),
    });
    await flush();
    expect(result.current.phase).toBe("ERROR");
    expect(result.current.error?.action).toBe("retry_turn");
  });
});
