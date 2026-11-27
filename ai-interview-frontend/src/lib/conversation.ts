/**
 * Conversation state machine for the live interview room.
 *
 * One phase at a time. Every phase change goes through `transition`, which refuses moves that
 * are not in TRANSITIONS. That is what prevents overlapping work: the microphone may only run in
 * LISTENING / USER_SPEAKING, so it can never capture while the AI is speaking, and an answer can
 * only be submitted from a listening phase, so it cannot be submitted twice.
 *
 *   INITIALIZING → AI_THINKING → AI_SPEAKING → LISTENING → USER_SPEAKING → PROCESSING_ANSWER
 *        ↑               ↑                                                       │
 *        └───────────────┴──────── (GENERATING_QUESTION when the server regenerates) ┘
 *   Any active phase → ERROR (recoverable) or COMPLETED (terminal).
 */

export type Phase =
  | "INITIALIZING"
  | "AI_THINKING"
  | "AI_SPEAKING"
  | "LISTENING"
  | "USER_SPEAKING"
  | "PROCESSING_ANSWER"
  | "GENERATING_QUESTION"
  | "COMPLETED"
  | "ERROR";

export const TRANSITIONS: Readonly<Record<Phase, readonly Phase[]>> = {
  // Page load: starting, resuming an open question, a saved answer awaiting retry, or finished.
  INITIALIZING: ["AI_THINKING", "LISTENING", "PROCESSING_ANSWER", "COMPLETED", "ERROR"],
  // The interviewer's turn is being prepared (start, or voice for a new message loading).
  AI_THINKING: ["AI_SPEAKING", "LISTENING", "COMPLETED", "ERROR"],
  // Audio is playing. The microphone is off.
  AI_SPEAKING: ["LISTENING", "COMPLETED", "ERROR"],
  // Waiting for the candidate (microphone on in hands-free voice mode, or typing).
  // → AI_THINKING: replay the question.
  LISTENING: ["USER_SPEAKING", "PROCESSING_ANSWER", "AI_THINKING", "COMPLETED", "ERROR"],
  // Speech detected. → LISTENING when nothing usable was captured.
  USER_SPEAKING: ["LISTENING", "PROCESSING_ANSWER", "COMPLETED", "ERROR"],
  // The answer is being saved and analysed (one backend call produces the next turn).
  // → LISTENING only when the server state moved on and the room resynchronises.
  PROCESSING_ANSWER: ["GENERATING_QUESTION", "AI_THINKING", "LISTENING", "COMPLETED", "ERROR"],
  // The backend is regenerating the reply (policy override path).
  GENERATING_QUESTION: ["AI_THINKING", "LISTENING", "COMPLETED", "ERROR"],
  COMPLETED: [],
  // Recoverable: retry the answer, retry the interviewer's reply, or go back to listening.
  ERROR: ["AI_THINKING", "LISTENING", "PROCESSING_ANSWER", "COMPLETED"],
};

export function canTransition(from: Phase, to: Phase): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

/** Returns the next phase, or the current one when the move is not allowed. */
export function transition(from: Phase, to: Phase): Phase {
  return canTransition(from, to) ? to : from;
}

/** The microphone may only capture in these phases. */
export function micAllowed(phase: Phase): boolean {
  return phase === "LISTENING" || phase === "USER_SPEAKING";
}

/** Phases where the candidate waits for the system. */
export function isWaiting(phase: Phase): boolean {
  return phase === "AI_THINKING" || phase === "PROCESSING_ANSWER" || phase === "GENERATING_QUESTION";
}

/** A new answer can be submitted only from these phases (ERROR covers a manual retry/edit). */
export function canSubmit(phase: Phase): boolean {
  return phase === "LISTENING" || phase === "USER_SPEAKING" || phase === "ERROR";
}

export interface PhaseView {
  label: string;
  tone: "accent" | "danger" | "muted" | "success" | "warning";
}

export function phaseView(phase: Phase, opts: { voice: boolean; micOn: boolean; starting?: boolean }): PhaseView {
  switch (phase) {
    case "INITIALIZING":
      return { label: "Ready when you are", tone: "muted" };
    case "AI_THINKING":
      return { label: opts.starting ? "Preparing your interview" : "Preparing the next question", tone: "muted" };
    case "AI_SPEAKING":
      return { label: "AI is speaking", tone: "accent" };
    case "LISTENING":
      if (!opts.voice) return { label: "Your turn: type your answer", tone: "muted" };
      return opts.micOn ? { label: "Listening to you", tone: "danger" } : { label: "Microphone is off", tone: "warning" };
    case "USER_SPEAKING":
      return { label: "You are speaking", tone: "danger" };
    case "PROCESSING_ANSWER":
      return { label: "Analyzing your answer", tone: "muted" };
    case "GENERATING_QUESTION":
      return { label: "Preparing the next question", tone: "muted" };
    case "COMPLETED":
      return { label: "Interview completed", tone: "success" };
    case "ERROR":
      return { label: "Something needs your attention", tone: "warning" };
  }
}
