import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { Transcript } from "./Transcript";
import { msg } from "@/test/fixtures";

describe("Transcript (frontend/backend consistency)", () => {
  it("renders the exact server content, in seq order, de-duplicated by id", () => {
    const exact =
      "Hello! Thanks for joining.  Let's start:\nhow would you design a rate limiter?  ";
    const messages = [
      msg({ id: "c", seq: 3, role: "interviewer", kind: "follow_up", content: "Why a token bucket?", questionNumber: 2 }),
      msg({ id: "a", seq: 1, role: "interviewer", content: exact, questionNumber: 1 }),
      msg({ id: "b", seq: 2, role: "candidate", kind: "answer", content: "I'd use a token bucket <b>in Redis</b>." }),
      // Duplicate delivery (e.g. socket push + REST response) of the same message id.
      msg({ id: "b", seq: 2, role: "candidate", kind: "answer", content: "I'd use a token bucket <b>in Redis</b>." }),
    ];

    render(<Transcript messages={messages} currentQuestionId="c" />);

    const items = screen.getAllByTestId("transcript-message");
    expect(items.map((li) => li.getAttribute("data-message-id"))).toEqual(["a", "b", "c"]);

    const contents = screen.getAllByTestId("message-content").map((p) => p.textContent);
    // Byte-for-byte equal to what the backend returned — no trimming or rewriting.
    expect(contents).toEqual([exact, "I'd use a token bucket <b>in Redis</b>.", "Why a token bucket?"]);
    // HTML in content is rendered as text, not markup.
    expect(document.querySelector("b")).toBeNull();
  });

  it("marks only the backend's pending question as current", () => {
    const messages = [
      msg({ id: "q1", seq: 1, content: "First?" }),
      msg({ id: "a1", seq: 2, role: "candidate", kind: "answer", content: "Answer" }),
      msg({ id: "q2", seq: 3, kind: "follow_up", content: "Second?" }),
    ];
    render(<Transcript messages={messages} currentQuestionId="q2" />);
    const current = screen.getAllByTestId("transcript-message").filter((li) => li.hasAttribute("data-current"));
    expect(current).toHaveLength(1);
    expect(within(current[0]).getByTestId("message-content")).toHaveTextContent("Second?");
  });

  it("does not invent content when there are no messages", () => {
    render(<Transcript messages={[]} currentQuestionId={null} />);
    expect(screen.queryAllByTestId("transcript-message")).toHaveLength(0);
  });
});
