import { ApiError } from "./apiClient";
import type { AnswerResponse, InputMode } from "./types";
import { useInterviewStore } from "@/stores/interview";

export type SubmitFn = (
  sessionId: string,
  idempotencyKey: string,
  body: { questionMessageId: string; content: string; inputMode: InputMode },
) => Promise<AnswerResponse>;

export type SubmitOutcome =
  | { kind: "success"; response: AnswerResponse }
  | { kind: "retryable"; error: ApiError }
  | { kind: "busy"; error: ApiError }
  | { kind: "stale"; error: ApiError }
  | { kind: "failed"; error: ApiError };

/**
 * Submits (or retries) the current answer draft. The idempotency key is created on the
 * first attempt and reused for every retry until the backend confirms success.
 */
export async function submitAnswerAttempt(
  submit: SubmitFn,
  sessionId: string,
  questionMessageId: string,
  inputMode: InputMode,
): Promise<SubmitOutcome> {
  const store = useInterviewStore.getState();
  const { idempotencyKey, content } = store.beginAttempt(sessionId, questionMessageId);
  try {
    const response = await submit(sessionId, idempotencyKey, {
      questionMessageId,
      content,
      inputMode,
    });
    useInterviewStore.getState().completeAttempt(sessionId);
    return { kind: "success", response };
  } catch (e) {
    const error =
      e instanceof ApiError
        ? e
        : new ApiError({
            status: 0,
            code: "UNKNOWN",
            message: (e as Error)?.message ?? "Unknown error",
            retryable: true,
          });
    if (error.code === "SESSION_BUSY") {
      // Another request (likely the same answer) is in flight. Keep the key.
      useInterviewStore.getState().markRetryable(sessionId);
      return { kind: "busy", error };
    }
    if (
      error.code === "QUESTION_MISMATCH" ||
      error.code === "SESSION_NOT_ACTIVE" ||
      // An earlier answer to this question is saved and awaiting a reply: refetch, then retry it.
      error.code === "ANSWER_PENDING"
    ) {
      // Server state moved on; the caller should refetch the session.
      useInterviewStore.getState().resetAttempt(sessionId);
      return { kind: "stale", error };
    }
    if (error.retryable) {
      useInterviewStore.getState().markRetryable(sessionId);
      return { kind: "retryable", error };
    }
    useInterviewStore.getState().resetAttempt(sessionId);
    return { kind: "failed", error };
  }
}
