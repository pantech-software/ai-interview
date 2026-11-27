import { describe, expect, it } from "vitest";
import { TRANSITIONS, canSubmit, canTransition, isWaiting, micAllowed, phaseView, transition, type Phase } from "./conversation";

describe("conversation state machine", () => {
  it("follows the hands-free cycle", () => {
    const cycle: Phase[] = [
      "INITIALIZING",
      "AI_THINKING",
      "AI_SPEAKING",
      "LISTENING",
      "USER_SPEAKING",
      "PROCESSING_ANSWER",
      "AI_THINKING",
      "AI_SPEAKING",
      "LISTENING",
      "USER_SPEAKING",
      "PROCESSING_ANSWER",
      "GENERATING_QUESTION",
      "AI_THINKING",
      "AI_SPEAKING",
      "COMPLETED",
    ];
    let p: Phase = cycle[0]!;
    for (const next of cycle.slice(1)) {
      expect(canTransition(p, next), `${p} → ${next}`).toBe(true);
      p = transition(p, next);
    }
    expect(p).toBe("COMPLETED");
  });

  it("refuses overlapping moves", () => {
    // The microphone cannot open while the AI is speaking or thinking.
    expect(transition("AI_SPEAKING", "USER_SPEAKING")).toBe("AI_SPEAKING");
    expect(transition("AI_THINKING", "USER_SPEAKING")).toBe("AI_THINKING");
    // No second submission while one is processing, and no submission while the AI speaks.
    expect(transition("PROCESSING_ANSWER", "PROCESSING_ANSWER")).toBe("PROCESSING_ANSWER");
    expect(transition("AI_SPEAKING", "PROCESSING_ANSWER")).toBe("AI_SPEAKING");
    expect(transition("GENERATING_QUESTION", "PROCESSING_ANSWER")).toBe("GENERATING_QUESTION");
    // COMPLETED is terminal.
    for (const p of Object.keys(TRANSITIONS) as Phase[]) {
      if (p !== "COMPLETED") expect(transition("COMPLETED", p)).toBe("COMPLETED");
    }
  });

  it("lets every active phase reach ERROR and COMPLETED, and ERROR recover", () => {
    for (const p of Object.keys(TRANSITIONS) as Phase[]) {
      if (p === "COMPLETED" || p === "ERROR") continue;
      expect(canTransition(p, "ERROR"), p).toBe(true);
      expect(canTransition(p, "COMPLETED"), p).toBe(true);
    }
    expect(canTransition("ERROR", "PROCESSING_ANSWER")).toBe(true);
    expect(canTransition("ERROR", "LISTENING")).toBe(true);
    expect(canTransition("ERROR", "AI_THINKING")).toBe(true);
  });

  it("only allows the microphone and submissions in the candidate's turn", () => {
    const all = Object.keys(TRANSITIONS) as Phase[];
    expect(all.filter(micAllowed).sort()).toEqual(["LISTENING", "USER_SPEAKING"]);
    expect(all.filter(canSubmit).sort()).toEqual(["ERROR", "LISTENING", "USER_SPEAKING"]);
    expect(all.filter(isWaiting).sort()).toEqual(["AI_THINKING", "GENERATING_QUESTION", "PROCESSING_ANSWER"]);
  });

  it("labels every phase", () => {
    for (const p of Object.keys(TRANSITIONS) as Phase[]) {
      expect(phaseView(p, { voice: true, micOn: true }).label.length).toBeGreaterThan(3);
    }
    expect(phaseView("LISTENING", { voice: false, micOn: false }).label).toMatch(/type/i);
  });
});
