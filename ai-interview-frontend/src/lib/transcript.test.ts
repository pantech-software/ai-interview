import { describe, expect, it } from "vitest";
import {
  isSessionFinished,
  mergeMessages,
  mergeSessionDetail,
  normalizeMessages,
  selectCurrentQuestion,
  selectPendingAnswer,
} from "./transcript";
import { msg, session } from "@/test/fixtures";

describe("selectCurrentQuestion", () => {
  const messages = [
    msg({ id: "q1", seq: 1, content: "Q1?" }),
    msg({ id: "a1", seq: 2, role: "candidate", kind: "answer" }),
    msg({ id: "q2", seq: 3, content: "Q2?" }),
  ];

  it("returns exactly the message referenced by pendingQuestionMessageId", () => {
    expect(selectCurrentQuestion(session({ pendingQuestionMessageId: "q1" }), messages)?.id).toBe("q1");
    expect(selectCurrentQuestion(session({ pendingQuestionMessageId: "q2" }), messages)?.id).toBe("q2");
  });

  it("does not fall back to the latest interviewer message when nothing is pending", () => {
    expect(selectCurrentQuestion(session({ pendingQuestionMessageId: null }), messages)).toBeNull();
  });

  it("returns null when the pending id is unknown or points at a candidate message", () => {
    expect(selectCurrentQuestion(session({ pendingQuestionMessageId: "missing" }), messages)).toBeNull();
    expect(selectCurrentQuestion(session({ pendingQuestionMessageId: "a1" }), messages)).toBeNull();
  });
});

describe("message normalisation", () => {
  it("sorts by seq and dedupes by id", () => {
    const out = normalizeMessages([msg({ id: "b", seq: 2 }), msg({ id: "a", seq: 1 }), msg({ id: "b", seq: 2 })]);
    expect(out.map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("merges incoming messages without duplicating", () => {
    const out = mergeMessages([msg({ id: "a", seq: 1 })], [msg({ id: "a", seq: 1 }), msg({ id: "b", seq: 2 })]);
    expect(out.map((m) => m.id)).toEqual(["a", "b"]);
  });
});

describe("mergeSessionDetail", () => {
  it("ignores stale session snapshots", () => {
    const newer = session({ questionCount: 3, updatedAt: "2026-01-01T00:05:00.000Z" });
    const older = session({ questionCount: 2, updatedAt: "2026-01-01T00:04:00.000Z" });
    const merged = mergeSessionDetail({ session: newer, messages: [] }, { session: older });
    expect(merged?.session.questionCount).toBe(3);
  });

  it("completion is read only from session.status", () => {
    expect(isSessionFinished(session({ status: "in_progress", questionCount: 8, maxQuestions: 8 }))).toBe(false);
    expect(isSessionFinished(session({ status: "completed" }))).toBe(true);
    expect(isSessionFinished(session({ status: "ended_early" }))).toBe(true);
  });
});

describe("selectPendingAnswer", () => {
  const base = [
    msg({ id: "q1", seq: 1, content: "Q1?" }),
    msg({ id: "a1", seq: 2, role: "candidate", kind: "answer" }),
    msg({ id: "q2", seq: 3, content: "Q2?" }),
  ];

  it("is null when the pending question has no answer yet", () => {
    expect(selectPendingAnswer(session({ pendingQuestionMessageId: "q2" }), base)).toBeNull();
  });

  it("returns a saved answer to the pending question that has no interviewer reply", () => {
    const withAnswer = [...base, msg({ id: "a2", seq: 4, role: "candidate", kind: "answer" })];
    expect(selectPendingAnswer(session({ pendingQuestionMessageId: "q2" }), withAnswer)?.id).toBe("a2");
  });

  it("is null when the session is not in progress", () => {
    const withAnswer = [...base, msg({ id: "a2", seq: 4, role: "candidate", kind: "answer" })];
    expect(selectPendingAnswer(session({ pendingQuestionMessageId: "q2", status: "completed" }), withAnswer)).toBeNull();
  });
});
