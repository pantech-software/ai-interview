import { create } from "zustand";
import type { InputMode } from "@/lib/types";

export interface AnswerDraft {
  content: string;
  /** Question the in-flight/failed attempt targets. */
  questionMessageId: string | null;
  /**
   * Idempotency key for the current answer attempt. Generated once when the
   * answer is first submitted and reused for every retry, so the backend can
   * de-duplicate. Cleared only after a successful submission.
   */
  idempotencyKey: string | null;
  /** True after a retryable failure: content is frozen until the retry succeeds. */
  awaitingRetry: boolean;
}

const emptyDraft: AnswerDraft = {
  content: "",
  questionMessageId: null,
  idempotencyKey: null,
  awaitingRetry: false,
};

export const DEFAULT_SILENCE_MS = 1500;
export const SILENCE_OPTIONS_MS = [1200, 1500, 1800, 2500] as const;

export const newIdempotencyKey = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

interface InterviewUIState {
  drafts: Record<string, AnswerDraft>;
  inputMode: InputMode;
  setInputMode: (mode: InputMode) => void;
  /** Interviewer voice muted: stops current audio and suppresses autoplay. */
  muted: boolean;
  setMuted: (muted: boolean) => void;
  /**
   * Hands-free voice interview: after the interviewer speaks the microphone opens by itself and
   * the answer is submitted when the candidate stops talking. Off = manual microphone + Send.
   */
  handsFree: boolean;
  setHandsFree: (on: boolean) => void;
  /** Silence after speech before a spoken answer is submitted automatically. */
  silenceMs: number;
  setSilenceMs: (ms: number) => void;
  /**
   * Room mode chosen in the live room, per session. Voice: hands-free, no Send button.
   * Text: typed answers with a Send button. Defaults to the session's configured mode.
   */
  roomModes: Record<string, "voice" | "text">;
  setRoomMode: (sessionId: string, mode: "voice" | "text") => void;
  /** Speech-recognition locale override per interview language (e.g. en → "en-GB"). */
  speechLocales: Record<string, string>;
  setSpeechLocale: (language: string, locale: string) => void;
  getDraft: (sessionId: string) => AnswerDraft;
  setDraftContent: (sessionId: string, content: string) => void;
  /** Returns the key + frozen payload for this attempt, reusing an existing key for the same question. */
  beginAttempt: (
    sessionId: string,
    questionMessageId: string,
  ) => { idempotencyKey: string; content: string };
  markRetryable: (sessionId: string) => void;
  /** Called on non-retryable failure: keep the text, drop the key so a fresh attempt can be made. */
  resetAttempt: (sessionId: string) => void;
  completeAttempt: (sessionId: string) => void;
}

export const useInterviewStore = create<InterviewUIState>((set, get) => ({
  drafts: {},
  inputMode: "text",
  setInputMode: (inputMode) => set({ inputMode }),
  muted: false,
  setMuted: (muted) => set({ muted }),
  handsFree: true,
  setHandsFree: (handsFree) => set({ handsFree }),
  silenceMs: DEFAULT_SILENCE_MS,
  setSilenceMs: (silenceMs) => set({ silenceMs }),
  roomModes: {},
  setRoomMode: (sessionId, mode) => set((s) => ({ roomModes: { ...s.roomModes, [sessionId]: mode } })),
  speechLocales: {},
  setSpeechLocale: (language, locale) => set((s) => ({ speechLocales: { ...s.speechLocales, [language]: locale } })),
  getDraft: (sessionId) => get().drafts[sessionId] ?? emptyDraft,
  setDraftContent: (sessionId, content) =>
    set((s) => {
      const d = s.drafts[sessionId] ?? emptyDraft;
      if (d.awaitingRetry) return s; // frozen until retried
      return { drafts: { ...s.drafts, [sessionId]: { ...d, content } } };
    }),
  beginAttempt: (sessionId, questionMessageId) => {
    const d = get().drafts[sessionId] ?? emptyDraft;
    const reuse = d.idempotencyKey && d.questionMessageId === questionMessageId;
    const idempotencyKey = reuse ? d.idempotencyKey! : newIdempotencyKey();
    set((s) => ({
      drafts: {
        ...s.drafts,
        [sessionId]: { ...d, questionMessageId, idempotencyKey },
      },
    }));
    return { idempotencyKey, content: d.content };
  },
  markRetryable: (sessionId) =>
    set((s) => {
      const d = s.drafts[sessionId] ?? emptyDraft;
      return { drafts: { ...s.drafts, [sessionId]: { ...d, awaitingRetry: true } } };
    }),
  resetAttempt: (sessionId) =>
    set((s) => {
      const d = s.drafts[sessionId] ?? emptyDraft;
      return {
        drafts: {
          ...s.drafts,
          [sessionId]: { ...d, idempotencyKey: null, questionMessageId: null, awaitingRetry: false },
        },
      };
    }),
  completeAttempt: (sessionId) =>
    set((s) => ({ drafts: { ...s.drafts, [sessionId]: { ...emptyDraft } } })),
}));
