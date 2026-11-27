"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { canSubmit, isWaiting, transition, type Phase } from "@/lib/conversation";
import type { SubmitOutcome } from "@/lib/answerSubmission";
import { errorMessage } from "@/lib/errors";
import type { InputMode, Message, ProcessingStage, Session } from "@/lib/types";
import type { VoicePlayback } from "@/lib/voicePlayback";
import { useInterviewStore } from "@/stores/interview";
import { useSpeechCapture } from "./useSpeechCapture";

/** After this long in a waiting phase the room says so and resynchronises with the server. */
export const SLOW_NOTICE_MS = 20_000;
/** Beyond the backend's turn deadline (+ one in-flight attempt): stop waiting, offer recovery. */
export const HARD_TIMEOUT_MS = 200_000;
/** Interviewer audio that has not started playing by then is reported as a voice failure. */
export const VOICE_LOAD_TIMEOUT_MS = 25_000;

export type PauseReason =
  /** The browser blocked audio autoplay: a tap plays the question. */
  | "autoplay"
  /** Nothing was heard for a long time / recognition gave up: tap to listen again. */
  | "no_input"
  /** The candidate muted the microphone (or it is unavailable). */
  | "user";

export interface ConversationError {
  message: string;
  action: "retry_submit" | "retry_turn" | "resync" | "edit";
}

export interface UseConversationArgs {
  id: string;
  loaded: boolean;
  /**
   * Voice mode only: the candidate has interacted with the page (audio unlocked, microphone
   * permission requested). Until then nothing is spoken and the microphone stays off.
   */
  ready: boolean;
  session: Session | undefined;
  messages: Message[];
  currentQuestion: Message | null;
  latestInterviewer: Message | null;
  pendingAnswer: Message | null;
  finished: boolean;
  starting: boolean;
  serverProcessing: boolean;
  stage: ProcessingStage;
  /** Speak new interviewer messages (voice mode, voice on, TTS not known to be failing). */
  voiceOut: boolean;
  /** Voice mode: open the mic after each question and submit on silence. False = text mode. */
  autoSubmit: boolean;
  /** BCP-47 recognition locale, e.g. "en-US". */
  lang: string;
  silenceMs: number;
  controller: VoicePlayback;
  /** Submits the current draft for the pending question (idempotent, key kept across retries). */
  submitAnswer: (mode: InputMode) => Promise<SubmitOutcome>;
  /** Resumes a saved answer whose interviewer reply failed (POST /retry). Throws on failure. */
  retryPending: () => Promise<void>;
  refetch: () => void;
  /** Voice output failed for a message: the real reason (shown with a retry control). */
  onVoiceFailure: (message: string) => void;
  /** Voice output succeeded (clears a previous failure). */
  onVoiceSuccess?: () => void;
}

export function useConversation(a: UseConversationArgs) {
  const [phase, setPhase] = useState<Phase>("INITIALIZING");
  const phaseRef = useRef<Phase>("INITIALIZING");
  const [paused, setPaused] = useState<PauseReason | null>(null);
  const [error, setError] = useState<ConversationError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The waiting phase that has exceeded SLOW_NOTICE_MS (derived: stale once the phase changes). */
  const [slowPhase, setSlowPhase] = useState<Phase | null>(null);
  const slow = slowPhase !== null && slowPhase === phase;

  const live = useRef(a);
  useEffect(() => {
    live.current = a;
  });

  const go = useCallback((to: Phase) => {
    const from = phaseRef.current;
    const next = transition(from, to);
    if (next !== to && process.env.NODE_ENV !== "production") {
      console.warn(`[interview] refused transition ${from} → ${to}`);
    }
    phaseRef.current = next;
    setPhase(next);
    return next === to;
  }, []);

  // ---- Speech input ------------------------------------------------------------------------
  const inFlight = useRef(false);
  const submittedFor = useRef<string | null>(null);
  const autoRetried = useRef(new Set<string>());
  const lastMode = useRef<InputMode>("voice");
  const sendRef = useRef<(mode: InputMode) => Promise<void>>(async () => {});

  const capture = useSpeechCapture({
    lang: a.lang,
    silenceMs: a.silenceMs,
    onComplete: (text) => {
      const { id, currentQuestion } = live.current;
      // Never accept speech captured outside a listening phase (e.g. while the AI speaks).
      if (!currentQuestion || !canSubmit(phaseRef.current)) return;
      const store = useInterviewStore.getState();
      const prev = store.getDraft(id).content.trim();
      store.setDraftContent(id, prev ? `${prev} ${text}` : text);
      store.setInputMode("voice");
      void sendRef.current("voice");
    },
    onError: (err) => {
      setNotice(err.message);
      setPaused(err.recoverable ? "no_input" : "user");
      if (phaseRef.current === "USER_SPEAKING") go("LISTENING");
    },
  });
  const captureRef = useRef(capture);
  useEffect(() => {
    captureRef.current = capture;
  });

  useEffect(() => {
    if (capture.status === "speaking" && phaseRef.current === "LISTENING") go("USER_SPEAKING");
    // Nothing usable was recognised and capture went back to listening for the same answer.
    if (capture.status === "listening" && phaseRef.current === "USER_SPEAKING") go("LISTENING");
  }, [capture.status, go]);

  // ---- Submit --------------------------------------------------------------------------------
  const send = useCallback(
    async (mode: InputMode) => {
      const { id, currentQuestion, submitAnswer, refetch } = live.current;
      if (!currentQuestion || inFlight.current || !canSubmit(phaseRef.current)) return;
      // One submission per question; a retry from ERROR reuses the same idempotency key.
      if (submittedFor.current === currentQuestion.id && phaseRef.current !== "ERROR") return;
      const content = useInterviewStore.getState().getDraft(id).content.trim();
      if (!content) return; // never submit an empty transcript

      captureRef.current.cancel();
      live.current.controller.stop();
      inFlight.current = true;
      submittedFor.current = currentQuestion.id;
      lastMode.current = mode;
      setError(null);
      setNotice(null);
      go("PROCESSING_ANSWER");
      const outcome = await submitAnswer(mode);
      inFlight.current = false;

      switch (outcome.kind) {
        case "success":
          // The new interviewer message is presented by the effect below.
          break;
        case "retryable": {
          setError({
            message: `${outcome.error.message} Your answer is kept and nothing was lost. Retry to send it again.`,
            action: "retry_submit",
          });
          go("ERROR");
          // A dropped connection gets one automatic retry with the same idempotency key.
          if (outcome.error.status === 0 && !autoRetried.current.has(currentQuestion.id)) {
            autoRetried.current.add(currentQuestion.id);
            setTimeout(() => {
              if (phaseRef.current === "ERROR") void sendRef.current(mode);
            }, 2000);
          }
          break;
        }
        case "busy":
          setTimeout(refetch, 1500);
          break;
        case "stale":
          refetch();
          go("LISTENING");
          break;
        case "failed":
          submittedFor.current = null;
          setError({ message: outcome.error.message, action: "edit" });
          go("ERROR");
          break;
      }
    },
    [go],
  );
  useEffect(() => {
    sendRef.current = send;
  }, [send]);

  // ---- Interviewer turns ---------------------------------------------------------------------
  const presenting = useRef<string | null>(null);

  const afterQuestion = useCallback(
    (msg: Message, pause: PauseReason | null) => {
      if (msg.kind === "closing" || live.current.finished) {
        captureRef.current.cancel();
        go("COMPLETED");
        return;
      }
      setPaused(pause);
      go("LISTENING");
    },
    [go],
  );

  /** Speaks one interviewer message (unless voice is off), then hands the turn to the candidate. */
  const present = useCallback(
    async (msg: Message, opts: { forceVoice?: boolean } = {}) => {
      const { controller, voiceOut, onVoiceFailure, onVoiceSuccess } = live.current;
      presenting.current = msg.id;
      captureRef.current.cancel(); // never listen while the interviewer speaks
      setPaused(null);
      setError(null);
      setNotice(null);
      setSlowPhase(null);
      go("AI_THINKING");

      if (voiceOut || opts.forceVoice) {
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.stop();
        }, VOICE_LOAD_TIMEOUT_MS);
        const unsubscribe = controller.subscribe((s, mid) => {
          if (s === "playing" && mid === msg.id) {
            clearTimeout(timer);
            if (presenting.current === msg.id) go("AI_SPEAKING");
          }
        });
        const result = await controller.play(msg.id);
        clearTimeout(timer);
        unsubscribe();
        if (presenting.current !== msg.id) return; // superseded or interrupted
        if (result.ok) onVoiceSuccess?.();
        else if (result.reason === "autoplay_blocked") {
          presenting.current = null;
          afterQuestion(msg, "autoplay");
          return;
        } else if (result.reason !== "cancelled" || timedOut) {
          onVoiceFailure(
            timedOut
              ? "The interviewer's audio did not start within 25 seconds."
              : result.reason === "play_failed"
                ? "The browser could not play the interviewer's audio."
                : errorMessage(result.error, "The voice service did not return audio."),
          );
        }
      }
      presenting.current = null;
      afterQuestion(msg, null);
    },
    [go, afterQuestion],
  );

  // Present each new interviewer message exactly once. In voice mode the open question is also
  // (re)spoken after a reload, so the candidate hears what they are answering.
  const seeded = useRef(false);
  const handled = useRef(new Set<string>());
  // Synchronises the room with server messages and starts audio playback (external systems).
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!a.loaded || !a.session) return;
    if (!seeded.current) {
      seeded.current = true;
      const reSpeak = a.autoSubmit && a.currentQuestion && !a.pendingAnswer ? a.currentQuestion.id : null;
      for (const m of a.messages) if (m.role === "interviewer" && m.id !== reSpeak) handled.current.add(m.id);
      // Initial phase is derived once from the server state loaded for this session.
      if (a.finished) go("COMPLETED");
      else if (a.session.status === "created") go("AI_THINKING");
      else if (a.pendingAnswer && a.serverProcessing) go("PROCESSING_ANSWER");
      else if (a.currentQuestion && !reSpeak) go("LISTENING");
    }
    if (!a.ready) return; // voice mode waits for the start gesture
    const msg = a.latestInterviewer;
    if (!msg || handled.current.has(msg.id)) return;
    if (msg.id === a.currentQuestion?.id && a.pendingAnswer) return; // answered, reply pending
    handled.current.add(msg.id);
    void present(msg);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [
    a.loaded,
    a.ready,
    a.session,
    a.messages,
    a.latestInterviewer,
    a.finished,
    a.pendingAnswer,
    a.serverProcessing,
    a.currentQuestion,
    a.autoSubmit,
    go,
    present,
  ]);

  // Ended without a closing message (candidate ended, timed out): stop everything.
  useEffect(() => {
    if (a.finished && !presenting.current && phaseRef.current !== "COMPLETED") {
      captureRef.current.cancel();
      a.controller.stop();
      go("COMPLETED");
    }
  }, [a.finished, a.controller, go]);

  // The backend regenerates the reply separately only when policy overrides the model.
  useEffect(() => {
    if (a.stage === "generating" && phaseRef.current === "PROCESSING_ANSWER") go("GENERATING_QUESTION");
  }, [a.stage, go]);

  // A saved answer whose reply failed (provider error, crash, reload): offer the retry.
  useEffect(() => {
    if (!a.pendingAnswer || inFlight.current || a.serverProcessing) return;
    if (phase === "ERROR" || phase === "COMPLETED" || phase === "AI_THINKING" || phase === "AI_SPEAKING") return;
    captureRef.current.cancel();
    // Synchronises with server state (a saved answer that has no reply).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError({
      message:
        "Your answer was saved, but the interviewer could not respond (the AI service was unavailable). No question was used up. Retry to continue.",
      action: "retry_turn",
    });
    go("ERROR");
  }, [a.pendingAnswer, a.serverProcessing, phase, go]);

  // Voice mode: open the microphone when it is the candidate's turn.
  useEffect(() => {
    if (phase !== "LISTENING" || paused || !a.ready || !a.autoSubmit || !capture.supported || capture.active) return;
    if (!a.currentQuestion || a.pendingAnswer || inFlight.current) return;
    capture.start();
  }, [phase, paused, a.ready, a.autoSubmit, a.currentQuestion, a.pendingAnswer, capture]);

  // Leaving voice mode (switch to text): release the microphone.
  useEffect(() => {
    if (!a.autoSubmit) captureRef.current.cancel();
  }, [a.autoSubmit]);

  // Watchdog: never wait silently forever.
  useEffect(() => {
    if (!isWaiting(phase)) return;
    const slowTimer = setTimeout(() => {
      setSlowPhase(phase);
      live.current.refetch();
    }, SLOW_NOTICE_MS);
    const hardTimer = setTimeout(() => {
      if (phaseRef.current !== phase) return;
      live.current.refetch();
      setError({
        message: "The interviewer did not respond in time. Your answer is saved. Check again to continue.",
        action: "resync",
      });
      go("ERROR");
    }, HARD_TIMEOUT_MS);
    return () => {
      clearTimeout(slowTimer);
      clearTimeout(hardTimer);
    };
  }, [phase, go]);

  // Leaving the room: stop audio and the microphone.
  useEffect(
    () => () => {
      captureRef.current.cancel();
      live.current.controller.stop();
    },
    [],
  );

  // ---- Actions -------------------------------------------------------------------------------
  /** Skip the rest of the interviewer's audio and go to the candidate's turn. */
  const skipSpeech = useCallback(() => {
    const id = presenting.current;
    const msg = id ? live.current.messages.find((m) => m.id === id) : null;
    presenting.current = null;
    live.current.controller.stop();
    if (msg) afterQuestion(msg, null);
  }, [afterQuestion]);

  /**
   * Speak the current question again. Also the "Play question" tap after an autoplay block and
   * the "Retry voice" control: it always really requests audio, even after a failure.
   */
  const replay = useCallback(() => {
    const q = live.current.currentQuestion ?? (live.current.finished ? live.current.latestInterviewer : null);
    if (!q) return;
    if (phaseRef.current !== "LISTENING" && phaseRef.current !== "INITIALIZING" && phaseRef.current !== "COMPLETED") return;
    if (phaseRef.current === "COMPLETED") {
      void live.current.controller.play(q.id);
      return;
    }
    void present(q, { forceVoice: true });
  }, [present]);

  /** Listen now: unmute the microphone, or try again after "no speech" / a recognition error. */
  const listen = useCallback(() => {
    if (presenting.current) skipSpeech();
    setNotice(null);
    setPaused(null);
    capture.clearError();
    if (phaseRef.current === "ERROR" && error?.action === "edit") {
      setError(null);
      go("LISTENING");
    }
  }, [capture, error, go, skipSpeech]);

  /** Mute the microphone (the interview waits until it is unmuted). */
  const muteMic = useCallback(() => {
    captureRef.current.cancel();
    setPaused("user");
    if (phaseRef.current === "USER_SPEAKING") go("LISTENING");
  }, [go]);

  const retry = useCallback(async () => {
    const action = error?.action;
    if (action === "retry_submit") return send(lastMode.current);
    if (action === "resync") {
      setError(null);
      live.current.refetch();
      go("LISTENING");
      return;
    }
    if (action === "retry_turn") {
      if (inFlight.current) return;
      inFlight.current = true;
      setError(null);
      go("PROCESSING_ANSWER");
      try {
        await live.current.retryPending();
      } catch (err) {
        setError({ message: errorMessage(err, "Retry failed. Please try again."), action: "retry_turn" });
        go("ERROR");
      } finally {
        inFlight.current = false;
      }
    }
  }, [error, send, go]);

  return {
    phase,
    paused,
    error,
    notice,
    slow,
    capture,
    send,
    finishSpeaking: capture.finish,
    listen,
    muteMic,
    replay,
    skipSpeech,
    retry,
  };
}
