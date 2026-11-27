import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./apiClient";
import { submitAnswerAttempt, type SubmitFn } from "./answerSubmission";
import { useInterviewStore } from "@/stores/interview";
import { msg, session } from "@/test/fixtures";

const providerError = () =>
  new ApiError({ status: 502, code: "AI_PROVIDER_ERROR", message: "Provider failed.", retryable: true });

const okResponse = () => ({
  session: session({ pendingQuestionMessageId: "q2" }),
  answer: msg({ id: "a1", seq: 2, role: "candidate", kind: "answer" }),
  interviewerMessage: msg({ id: "q2", seq: 3 }),
  completed: false,
});

beforeEach(() => {
  useInterviewStore.setState({ drafts: {}, inputMode: "text" });
});

describe("answer submission idempotency", () => {
  it("reuses the same Idempotency-Key and content when retrying after a provider failure", async () => {
    const store = useInterviewStore.getState();
    store.setDraftContent("s1", "My answer");

    const submit = vi
      .fn<SubmitFn>()
      .mockRejectedValueOnce(providerError())
      .mockRejectedValueOnce(providerError())
      .mockResolvedValueOnce(okResponse());

    const r1 = await submitAnswerAttempt(submit, "s1", "q1", "text");
    expect(r1.kind).toBe("retryable");
    // Content is frozen while a retry is pending.
    useInterviewStore.getState().setDraftContent("s1", "edited");
    expect(useInterviewStore.getState().getDraft("s1").content).toBe("My answer");

    const r2 = await submitAnswerAttempt(submit, "s1", "q1", "text");
    expect(r2.kind).toBe("retryable");
    const r3 = await submitAnswerAttempt(submit, "s1", "q1", "text");
    expect(r3.kind).toBe("success");

    const keys = submit.mock.calls.map((c) => c[1]);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/.+/);
    for (const call of submit.mock.calls) {
      expect(call[0]).toBe("s1");
      expect(call[2]).toEqual({ questionMessageId: "q1", content: "My answer", inputMode: "text" });
    }

    // After success the draft resets, so the next answer gets a fresh key.
    expect(useInterviewStore.getState().getDraft("s1")).toMatchObject({ content: "", idempotencyKey: null });
    useInterviewStore.getState().setDraftContent("s1", "Next answer");
    submit.mockResolvedValueOnce(okResponse());
    await submitAnswerAttempt(submit, "s1", "q2", "text");
    expect(submit.mock.calls[3][1]).not.toBe(keys[0]);
  });

  it("keeps the key on SESSION_BUSY so the in-flight answer is not duplicated", async () => {
    useInterviewStore.getState().setDraftContent("s1", "Answer");
    const busy = new ApiError({ status: 409, code: "SESSION_BUSY", message: "busy", retryable: false });
    const submit = vi.fn<SubmitFn>().mockRejectedValueOnce(busy).mockResolvedValueOnce(okResponse());
    expect((await submitAnswerAttempt(submit, "s1", "q1", "text")).kind).toBe("busy");
    expect((await submitAnswerAttempt(submit, "s1", "q1", "text")).kind).toBe("success");
    expect(submit.mock.calls[0][1]).toBe(submit.mock.calls[1][1]);
  });

  it("drops the key on a non-retryable failure so a corrected answer gets a new key", async () => {
    useInterviewStore.getState().setDraftContent("s1", "x");
    const bad = new ApiError({ status: 400, code: "VALIDATION_ERROR", message: "too short", retryable: false });
    const submit = vi.fn<SubmitFn>().mockRejectedValueOnce(bad).mockResolvedValueOnce(okResponse());
    expect((await submitAnswerAttempt(submit, "s1", "q1", "text")).kind).toBe("failed");
    useInterviewStore.getState().setDraftContent("s1", "a longer answer");
    await submitAnswerAttempt(submit, "s1", "q1", "text");
    expect(submit.mock.calls[0][1]).not.toBe(submit.mock.calls[1][1]);
    expect(submit.mock.calls[1][2].content).toBe("a longer answer");
  });

  it("reports stale state on QUESTION_MISMATCH", async () => {
    useInterviewStore.getState().setDraftContent("s1", "x");
    const mismatch = new ApiError({ status: 409, code: "QUESTION_MISMATCH", message: "moved on", retryable: false });
    const submit = vi.fn<SubmitFn>().mockRejectedValueOnce(mismatch);
    expect((await submitAnswerAttempt(submit, "s1", "q1", "text")).kind).toBe("stale");
  });
});
