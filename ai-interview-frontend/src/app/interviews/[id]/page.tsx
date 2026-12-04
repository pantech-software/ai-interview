"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { InterviewerAvatar, type AvatarState } from "@/components/interview/InterviewerAvatar";
import { CoverageList } from "@/components/interview/InterviewProgress";
import { RoomStatusBar } from "@/components/interview/RoomStatusBar";
import { Transcript } from "@/components/interview/Transcript";
import { Waveform } from "@/components/interview/Waveform";
import { ProctoringAlertBanner, ProctoringGate, ProctoringPanel } from "@/components/proctoring/ProctoringUI";
import { useProctorState, useProctoringController } from "@/hooks/useProctoring";
import { proctoringApi } from "@/lib/proctoring/api";
import { Alert, Badge, Button, Card, Select, Spinner, Textarea, cn } from "@/components/ui";
import { qk, useAvatarUrl, useSessionDetail, useVoiceStatus } from "@/hooks/queries";
import { useConversation } from "@/hooks/useConversation";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { useSessionSocket } from "@/hooks/useSessionSocket";
import { useVoicePlayback } from "@/hooks/useVoicePlayback";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/apiClient";
import { submitAnswerAttempt } from "@/lib/answerSubmission";
import { AudioMeter } from "@/lib/audioMeter";
import { isWaiting, micAllowed, phaseView } from "@/lib/conversation";
import { errorMessage } from "@/lib/errors";
import { evaluationLabel, humanize, languageLabel, typeLabel } from "@/lib/format";
import { CAPTURE_ERROR_CATEGORY } from "@/lib/speechCapture";
import { SPEECH_LOCALES, speechLocaleFor } from "@/lib/speechLocale";
import { clearStartKey, getStartKey } from "@/lib/startKey";
import {
  isSessionFinished,
  mergeSessionDetail,
  normalizeMessages,
  selectCurrentQuestion,
  selectPendingAnswer,
} from "@/lib/transcript";
import type { InputMode, Message, SessionDetail } from "@/lib/types";
import { SILENCE_OPTIONS_MS, newIdempotencyKey, useInterviewStore } from "@/stores/interview";

const toneDot: Record<string, string> = {
  accent: "bg-accent",
  danger: "bg-danger animate-pulse",
  muted: "bg-muted",
  success: "bg-success",
  warning: "bg-warning",
};

type MicPermission = "unknown" | "granted" | "denied" | "unavailable";

/** True once the page has received a user gesture (audio may autoplay after that). */
function hasUserActivation(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
  return ua?.hasBeenActive ?? false;
}

function LiveInterview({ id }: { id: string }) {
  const qc = useQueryClient();
  const detail = useSessionDetail(id);
  const avatarUrl = useAvatarUrl();
  const voiceStatus = useVoiceStatus();
  const muted = useInterviewStore((s) => s.muted);
  const setMuted = useInterviewStore((s) => s.setMuted);
  const silenceMs = useInterviewStore((s) => s.silenceMs);
  const setSilenceMs = useInterviewStore((s) => s.setSilenceMs);
  const roomModeOverride = useInterviewStore((s) => s.roomModes[id]);
  const setRoomMode = useInterviewStore((s) => s.setRoomMode);
  const speechLocales = useInterviewStore((s) => s.speechLocales);
  const setSpeechLocale = useInterviewStore((s) => s.setSpeechLocale);
  const draft = useInterviewStore((s) => s.drafts[id]) ?? {
    content: "",
    questionMessageId: null,
    idempotencyKey: null,
    awaitingRetry: false,
  };
  const setDraftContent = useInterviewStore((s) => s.setDraftContent);

  const [confirmEnd, setConfirmEnd] = useState(false);
  const [voiceFailure, setVoiceFailure] = useState<string | null>(null);
  const [showTranscript, setShowTranscript] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  // Voice mode needs one user gesture before audio can play and the microphone can open.
  const [ready, setReady] = useState(hasUserActivation);
  const [micPermission, setMicPermission] = useState<MicPermission>("unknown");

  const [meter] = useState(() => new AudioMeter());
  useEffect(() => () => meter.dispose(), [meter]);

  const { stage, connected } = useSessionSocket(id);
  const network = useNetworkStatus(connected);
  const { controller, state: playState, messageId: speakingId } = useVoicePlayback(id, meter);

  const session = detail.data?.session;
  const messages = useMemo(() => normalizeMessages(detail.data?.messages ?? []), [detail.data?.messages]);
  const currentQuestion = selectCurrentQuestion(session, messages);
  const pendingAnswer = selectPendingAnswer(session, messages);
  const finished = session ? isSessionFinished(session) : false;
  const latestInterviewer = useMemo(
    () => [...messages].reverse().find((m) => m.role === "interviewer") ?? null,
    [messages],
  );
  const roomMode: "voice" | "text" = roomModeOverride ?? session?.config.mode ?? "voice";
  const voiceMode = roomMode === "voice";
  const ttsAvailable = voiceStatus.data?.tts.available ?? false;
  const ttsReason = voiceStatus.data?.tts.reason ?? null;
  const voiceOut = voiceMode && !muted && ttsAvailable;
  const language = session?.config.language ?? "en";
  const recognitionLang = speechLocaleFor(language, speechLocales[language]);

  // ---- Proctoring (webcam monitoring + recording, only for proctored sessions) --------------
  const proctored = !!session?.config.proctored;
  const proctoringConfig = useQuery({ queryKey: ["proctoring-config"], queryFn: proctoringApi.config, enabled: proctored, staleTime: 10 * 60_000 });
  const proctoringStatus = useQuery({ queryKey: ["proctoring", id], queryFn: () => proctoringApi.status(id), enabled: proctored });
  const proctor = useProctoringController(id, proctored);
  const proctorState = useProctorState(proctor);
  // True once the candidate consented (this page) and turned the camera on: the interview may start.
  const [proctoringReady, setProctoringReady] = useState(false);
  const [gateBusy, setGateBusy] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);

  const applyDetail = useCallback(
    (update: { session?: SessionDetail["session"]; messages?: Message[] }) => {
      qc.setQueryData<SessionDetail | undefined>(qk.session(id), (prev) => mergeSessionDetail(prev, update));
    },
    [qc, id],
  );

  // ---- Start (once, with a stable idempotency key) ------------------------------
  const start = useMutation({
    mutationFn: () => api.startSession(id, getStartKey(id, newIdempotencyKey)),
    onSuccess: (res) => {
      clearStartKey(id);
      applyDetail(res);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) void detail.refetch();
    },
  });
  const startRequested = useRef(false);
  const status = session?.status;
  const startMutate = start.mutate;
  useEffect(() => {
    if (status === "created" && !startRequested.current && (!proctored || proctoringReady)) {
      startRequested.current = true;
      startMutate();
    }
  }, [status, startMutate, proctored, proctoringReady]);

  // Monitoring + recording begin once the interview is actually in progress (after consent).
  const monitoring = proctorState?.monitoring ?? false;
  useEffect(() => {
    if (proctor && proctoringReady && status === "in_progress" && !monitoring) void proctor.beginMonitoring();
  }, [proctor, proctoringReady, status, monitoring]);
  // The interview ended: stop recording (queued uploads keep draining while the page is open).
  const sessionFinished = !!session && isSessionFinished(session);
  useEffect(() => {
    if (proctor && sessionFinished && monitoring) void proctor.stop("interview_ended");
  }, [proctor, sessionFinished, monitoring]);

  // ---- Complete (candidate ends) --------------------------------------------------
  const end = useMutation({
    mutationFn: () => api.completeSession(id, "candidate_ended"),
    onSuccess: (res) => {
      applyDetail(res);
      setConfirmEnd(false);
      controller.stop();
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: qk.stats });
    },
  });

  // ---- Resume a saved answer whose interviewer reply failed ------------------------
  const retryTurn = useMutation({
    mutationFn: () => api.retryTurn(id),
    onSuccess: (res) => {
      useInterviewStore.getState().completeAttempt(id);
      applyDetail({ session: res.session, messages: [res.answer, res.interviewerMessage] });
      void qc.invalidateQueries({ queryKey: ["sessions"] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) void detail.refetch();
    },
  });

  // ---- Submit (the draft for the pending question; idempotent) -------------------------
  const submitAnswer = useCallback(
    async (mode: InputMode) => {
      const outcome = await submitAnswerAttempt(api.submitAnswer, id, currentQuestion!.id, mode);
      if (outcome.kind === "success") {
        applyDetail({
          session: outcome.response.session,
          messages: [outcome.response.answer, outcome.response.interviewerMessage],
        });
        void qc.invalidateQueries({ queryKey: ["sessions"] });
        if (outcome.response.completed) void qc.invalidateQueries({ queryKey: qk.stats });
      }
      return outcome;
    },
    [id, currentQuestion, applyDetail, qc],
  );

  const refetch = detail.refetch;
  const conv = useConversation({
    id,
    loaded: !!detail.data,
    // A proctored interview does not speak or listen until the candidate passed the consent gate.
    ready: (!voiceMode || ready) && (!proctored || proctoringReady),
    session,
    messages,
    currentQuestion,
    latestInterviewer,
    pendingAnswer,
    finished,
    starting: start.isPending,
    serverProcessing: !!session?.processing,
    stage,
    voiceOut,
    autoSubmit: voiceMode,
    lang: recognitionLang,
    silenceMs,
    controller,
    submitAnswer,
    retryPending: async () => {
      await retryTurn.mutateAsync();
    },
    refetch: () => void refetch(),
    onVoiceFailure: (message) => {
      setVoiceFailure(message);
      // A configuration/account problem is then reported by /voice/status for later questions.
      void qc.invalidateQueries({ queryKey: qk.voiceStatus });
    },
    onVoiceSuccess: () => {
      setVoiceFailure(null);
      if (!ttsAvailable) void qc.invalidateQueries({ queryKey: qk.voiceStatus });
    },
  });
  const { phase, capture } = conv;

  // If the server moved past the question an earlier attempt targeted, that attempt
  // succeeded server-side (e.g. it was still processing): clear it.
  useEffect(() => {
    if (
      !isWaiting(phase) &&
      draft.idempotencyKey &&
      draft.questionMessageId &&
      session &&
      session.pendingQuestionMessageId !== draft.questionMessageId &&
      messages.some(
        (m) =>
          m.role === "candidate" &&
          m.seq > (messages.find((q) => q.id === draft.questionMessageId)?.seq ?? Infinity),
      )
    ) {
      useInterviewStore.getState().completeAttempt(id);
    }
  }, [phase, draft.idempotencyKey, draft.questionMessageId, session, messages, id]);

  const micOn = capture.active;
  useEffect(() => {
    if (micOn) void meter.attachMicrophone();
    else meter.detach("mic");
  }, [micOn, meter]);

  /** The start gesture: unlock audio playback and ask for the microphone up front. */
  const startVoice = async () => {
    await meter.unlock();
    if (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
        setMicPermission("granted");
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        setMicPermission(name === "NotAllowedError" || name === "SecurityError" ? "denied" : "unavailable");
      }
    } else {
      setMicPermission("unavailable");
    }
    setReady(true);
  };

  /** Consent (first time) → voice gesture → interview may start / resume with monitoring. */
  const acceptProctoring = async () => {
    setGateBusy(true);
    setGateError(null);
    try {
      if (!proctoringStatus.data?.consent) {
        const version = proctoringConfig.data?.consentVersion;
        if (!version) throw new Error("The consent text has not loaded yet. Try again in a moment.");
        await proctoringApi.consent(id, version);
        void proctoringStatus.refetch();
      }
      if (voiceMode && !ready) await startVoice();
      setProctoringReady(true);
    } catch (err) {
      setGateError(errorMessage(err, "Could not record your consent. Check your connection and try again."));
    } finally {
      setGateBusy(false);
    }
  };

  const switchMode = (mode: "voice" | "text") => {
    if (mode === "text") {
      capture.cancel();
      controller.stop();
    }
    setRoomMode(id, mode);
  };

  const toggleInterviewerVoice = () => {
    if (!muted && (phase === "AI_SPEAKING" || phase === "AI_THINKING")) conv.skipSpeech();
    setMuted(!muted);
  };

  // ---- Render -------------------------------------------------------------------------------
  if (detail.isPending) {
    return (
      <p className="p-6 text-sm text-muted">
        <Spinner className="mr-2" /> Loading interview…
      </p>
    );
  }
  if (detail.isError || !session) {
    return <Alert>{errorMessage(detail.error, "Could not load this interview.")}</Alert>;
  }

  const needsProctoringGate =
    proctored && !proctoringReady && (session.status === "created" || session.status === "in_progress");
  if (needsProctoringGate) {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <Card className="flex flex-wrap items-center gap-2 p-4">
          <h1 className="mr-auto truncate text-base font-semibold sm:text-lg">{session.config.title || session.config.subject}</h1>
          <Badge>{typeLabel(session.config.interviewType)}</Badge>
          <Badge>Proctored</Badge>
        </Card>
        {proctoringConfig.isError || proctoringStatus.isError ? (
          <Alert>{errorMessage(proctoringConfig.error ?? proctoringStatus.error, "Could not load the monitoring settings.")}</Alert>
        ) : !proctor || !proctoringConfig.data || !proctoringStatus.data ? (
          <p className="p-6 text-sm text-muted">
            <Spinner className="mr-2" /> Preparing monitoring…
          </p>
        ) : (
          <ProctoringGate
            ctrl={proctor}
            state={proctorState}
            disclosures={proctoringConfig.data.disclosures}
            retentionDays={proctoringConfig.data.retentionDays}
            resume={!!proctoringStatus.data.consent}
            busy={gateBusy}
            error={gateError}
            onAccept={() => void acceptProctoring()}
          />
        )}
      </div>
    );
  }

  const waiting = isWaiting(phase) || start.isPending;
  const speaking = playState === "playing";
  const listening = micAllowed(phase) && micOn;
  const avatarState: AvatarState = speaking ? "speaking" : listening ? "listening" : waiting ? "thinking" : "idle";
  const spotlight = currentQuestion ?? (finished ? latestInterviewer : null);
  const offline = network.level === "offline";
  const inProgress = session.status === "in_progress";
  const needsGesture = voiceMode && !ready && !finished && session.status !== "abandoned";
  const view = needsGesture
    ? { label: "Ready when you are", tone: "muted" as const }
    : phaseView(phase, { voice: voiceMode, micOn, starting: start.isPending || session.status === "created" });
  const canAnswer = inProgress && !!currentQuestion && !finished && !pendingAnswer;
  const composerLocked = waiting || phase === "AI_SPEAKING" || draft.awaitingRetry;
  const captureError = capture.error;
  const micDenied = micPermission === "denied" || captureError?.code === "permission-denied";
  const speechUnsupported = voiceMode && !capture.supported && ready;

  return (
    <div className="flex flex-col gap-4">
      {/* Header */}
      <Card className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="mr-auto truncate text-base font-semibold sm:text-lg">
            {session.config.title || session.config.subject}
          </h1>
          <Badge>{typeLabel(session.config.interviewType)}</Badge>
          <Badge>{humanize(session.config.difficulty)}</Badge>
          <Badge>{languageLabel[session.config.language] ?? session.config.language}</Badge>
          <Badge>{voiceMode ? "Voice mode" : "Text mode"}</Badge>
          {proctored && <Badge className="border-danger/40 text-danger">Proctored</Badge>}
          {inProgress && (
            <Button variant="secondary" className="px-3 py-1.5" onClick={() => setConfirmEnd(true)} disabled={isWaiting(phase)}>
              End interview
            </Button>
          )}
        </div>
        <RoomStatusBar session={session} network={network} />
      </Card>

      {offline && <Alert tone="warning">{network.detail}</Alert>}
      {proctored && proctorState && <ProctoringAlertBanner alerts={proctorState.alerts} />}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card className="flex flex-col items-center gap-4 px-4 py-6 text-center sm:px-8">
            <InterviewerAvatar imageUrl={avatarUrl} state={avatarState} />

            {/* The ONE primary status */}
            {session.status !== "abandoned" && (
              <p
                data-testid="conversation-phase"
                data-phase={phase}
                className="flex items-center gap-2 rounded-full bg-surface-2 px-4 py-1.5 text-base font-medium"
                role="status"
                aria-live="polite"
              >
                {waiting && !needsGesture ? (
                  <Spinner />
                ) : (
                  <span aria-hidden className={cn("h-2.5 w-2.5 rounded-full", toneDot[view.tone])} />
                )}
                {view.label}
              </p>
            )}

            {voiceMode && (
              <Waveform
                meter={meter}
                active={speaking || listening}
                tone={listening ? "danger" : "accent"}
                label={speaking ? "AI is speaking" : listening ? "Microphone on" : "Microphone off"}
                className="w-full max-w-sm"
              />
            )}

            <AnimatePresence mode="wait">
              {session.status === "created" ? (
                <motion.div key="starting" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex flex-col items-center gap-3">
                  {start.isError && (
                    <>
                      <Alert>{errorMessage(start.error, "Could not start the interview.")}</Alert>
                      <p className="text-xs text-muted">Nothing was lost. Your interview has not started yet.</p>
                      <Button onClick={() => start.mutate()} loading={start.isPending}>
                        Try again
                      </Button>
                    </>
                  )}
                </motion.div>
              ) : spotlight ? (
                <motion.div
                  key={spotlight.id}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.25 }}
                  className="w-full max-w-2xl"
                >
                  {spotlight.questionNumber != null && (
                    <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">
                      Question {spotlight.questionNumber} of {session.maxQuestions}
                      {spotlight.kind === "follow_up" ? " · Follow-up" : ""}
                    </p>
                  )}
                  {/* Exact backend content — never rewritten. */}
                  <p data-testid="current-question" className="whitespace-pre-wrap text-lg leading-relaxed sm:text-xl">
                    {spotlight.content}
                  </p>
                </motion.div>
              ) : null}
            </AnimatePresence>

            {/* Voice-mode start gesture: unlocks audio and asks for the microphone */}
            {needsGesture && (
              <div className="flex flex-col items-center gap-2">
                <Button className="px-6 py-3 text-base" onClick={() => void startVoice()}>
                  🎙 Start voice interview
                </Button>
                <p className="max-w-sm text-xs text-muted">
                  The interviewer will speak each question, then listen. Just answer out loud — your answer is sent
                  when you pause.
                </p>
              </div>
            )}

            {/* Live transcript */}
            {voiceMode && (micOn || phase === "PROCESSING_ANSWER") && (
              <div className="w-full max-w-2xl text-left">
                <p className="mb-1 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted">
                  <span aria-hidden className={cn("h-2 w-2 rounded-full", micOn ? "bg-danger animate-pulse" : "bg-muted")} />
                  {micOn ? "Microphone on" : "Your answer"}
                </p>
                <p data-testid="live-transcript" className="min-h-12 rounded-lg border border-border px-3 py-2 text-sm" aria-live="polite">
                  {micOn ? (
                    <>
                      {capture.transcript.final}
                      {capture.transcript.interim && <span className="text-muted"> {capture.transcript.interim}</span>}
                      {!capture.transcript.final && !capture.transcript.interim && (
                        <span className="text-muted">Start speaking — your words appear here.</span>
                      )}
                    </>
                  ) : (
                    draft.content || messages.filter((m) => m.role === "candidate").at(-1)?.content
                  )}
                </p>
              </div>
            )}

            {conv.slow && waiting && (
              <p className="text-xs text-muted" role="status">
                This is taking longer than usual. Your answer is saved; the interview continues automatically.
              </p>
            )}

            {/* Voice controls (no Send / Speak answer buttons in voice mode) */}
            {voiceMode && inProgress && ready && (
              <div className="flex flex-wrap items-center justify-center gap-2">
                {conv.paused === "autoplay" && <Button onClick={conv.replay}>▶ Play question</Button>}
                {phase === "AI_SPEAKING" && (
                  <Button variant="ghost" onClick={conv.skipSpeech}>
                    Skip
                  </Button>
                )}
                {micAllowed(phase) && micOn && capture.status === "speaking" && (
                  <Button variant="secondary" onClick={conv.finishSpeaking}>
                    ✓ I&apos;m done
                  </Button>
                )}
                {micAllowed(phase) && micOn && (
                  <Button variant="ghost" onClick={conv.muteMic}>
                    Mute microphone
                  </Button>
                )}
                {micAllowed(phase) && !micOn && conv.paused && conv.paused !== "autoplay" && capture.supported && !micDenied && (
                  <Button onClick={conv.listen}>🎙 {conv.paused === "user" ? "Unmute microphone" : "Listen again"}</Button>
                )}
              </div>
            )}

            {/* Speech recognition problems: exact category + what to do */}
            {voiceMode && ready && (captureError || micDenied || speechUnsupported) && (
              <div className="flex max-w-md flex-col items-center gap-2" role="alert">
                <p className="text-sm text-warning">
                  <strong>
                    {speechUnsupported
                      ? CAPTURE_ERROR_CATEGORY.unsupported
                      : micDenied
                        ? CAPTURE_ERROR_CATEGORY["permission-denied"]
                        : CAPTURE_ERROR_CATEGORY[captureError!.code]}
                    :
                  </strong>{" "}
                  {speechUnsupported
                    ? "Speech recognition isn't available in this browser. Use Chrome or Edge, or switch to text mode."
                    : micDenied
                      ? "Allow microphone access for this site in your browser settings, then reload — or switch to text mode."
                      : captureError!.message}
                </p>
                {(micDenied || speechUnsupported || captureError?.recoverable === false) && (
                  <Button variant="secondary" onClick={() => switchMode("text")}>
                    Switch to text mode
                  </Button>
                )}
              </div>
            )}

            {/* Interviewer voice status: explicit, never silently skipped */}
            {voiceMode && inProgress && ready && (
              <div className="flex max-w-md flex-col items-center gap-1 text-xs" data-testid="interviewer-voice">
                {muted ? (
                  <p className="text-muted">
                    Interviewer voice is <strong>off</strong> — questions are shown as text.{" "}
                    <button type="button" className="text-accent underline" onClick={toggleInterviewerVoice}>
                      Turn on
                    </button>
                  </p>
                ) : voiceFailure || (voiceStatus.data && !ttsAvailable) ? (
                  <>
                    <p className="text-warning" role="alert">
                      <strong>Interviewer voice unavailable:</strong> {voiceFailure ?? ttsReason ?? "Voice output is not configured."}
                    </p>
                    {currentQuestion && micAllowed(phase) && (
                      <button type="button" className="text-accent underline" onClick={conv.replay}>
                        Retry voice
                      </button>
                    )}
                  </>
                ) : (
                  <p className="text-muted">
                    Interviewer voice on ·{" "}
                    <button type="button" className="underline" onClick={toggleInterviewerVoice}>
                      Turn off
                    </button>
                  </p>
                )}
              </div>
            )}

            {conv.notice && !captureError && <p className="text-xs text-warning" role="status">{conv.notice}</p>}

            {/* Mode switch + voice settings */}
            {inProgress && (
              <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted">
                <button type="button" className="underline" onClick={() => switchMode(voiceMode ? "text" : "voice")}>
                  {voiceMode ? "Switch to text mode" : "Switch to voice mode"}
                </button>
                {voiceMode && (
                  <button type="button" className="underline" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)}>
                    Voice settings
                  </button>
                )}
              </div>
            )}
            {voiceMode && inProgress && showSettings && (
              <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-muted">
                <label className="flex items-center gap-1.5">
                  Send after a pause of
                  <Select
                    aria-label="Pause before sending"
                    className="w-auto py-0.5 text-xs"
                    value={silenceMs}
                    onChange={(e) => setSilenceMs(Number(e.target.value))}
                  >
                    {SILENCE_OPTIONS_MS.map((ms) => (
                      <option key={ms} value={ms}>
                        {(ms / 1000).toFixed(1)} s
                      </option>
                    ))}
                  </Select>
                </label>
                {(SPEECH_LOCALES[language]?.length ?? 0) > 1 && (
                  <label className="flex items-center gap-1.5">
                    Recognition accent
                    <Select
                      aria-label="Speech recognition language"
                      className="w-auto py-0.5 text-xs"
                      value={recognitionLang}
                      onChange={(e) => setSpeechLocale(language, e.target.value)}
                    >
                      {SPEECH_LOCALES[language]!.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </Select>
                  </label>
                )}
              </div>
            )}
          </Card>

          {/* Recoverable errors: nothing is lost, one clear action */}
          {conv.error && phase === "ERROR" && (
            <Card className="flex flex-col gap-3">
              <Alert tone={conv.error.action === "edit" ? "danger" : "warning"}>{conv.error.message}</Alert>
              {conv.error.action !== "edit" ? (
                <Button className="self-end" onClick={() => void conv.retry()} disabled={offline} loading={retryTurn.isPending}>
                  {conv.error.action === "resync" ? "Check again" : "Retry"}
                </Button>
              ) : (
                voiceMode && (
                  <Button className="self-end" onClick={conv.listen}>
                    Answer again
                  </Button>
                )
              )}
            </Card>
          )}

          {finished && (
            <Card className="flex flex-col items-start gap-2">
              <h2 className="font-medium">
                {session.status === "completed" ? "Interview complete" : "Interview ended early"}
              </h2>
              <p className="text-sm text-muted">{evaluationLabel[session.evaluationStatus]}.</p>
              {proctored && (proctorState?.upload.pending ?? 0) > 0 && (
                <p className="text-sm text-warning" role="status">
                  Uploading your interview recording ({proctorState!.upload.pending} item(s) left). Please keep this page open
                  until it finishes. If you close it, the upload resumes the next time you open this interview.
                </p>
              )}
              <Link
                href={`/interviews/${id}/report`}
                className="mt-2 inline-flex rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg"
              >
                View result
              </Link>
            </Card>
          )}

          {session.status === "abandoned" && (
            <Alert tone="info">This interview was cancelled before it started.</Alert>
          )}

          {/* Text mode only: typed answers with a Send button */}
          {!voiceMode && canAnswer && (
            <Card className="flex flex-col gap-3">
              <label htmlFor="answer" className="text-sm font-medium">
                Your answer
              </label>
              <Textarea
                id="answer"
                rows={5}
                maxLength={8000}
                placeholder="Type your answer…"
                value={draft.content}
                readOnly={composerLocked}
                onChange={(e) => setDraftContent(id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void conv.send("text");
                  }
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <span className="hidden text-xs text-muted sm:inline">Ctrl+Enter to send</span>
                <Button
                  className="ml-auto"
                  onClick={() => void conv.send("text")}
                  loading={phase === "PROCESSING_ANSWER"}
                  disabled={!draft.content.trim() || composerLocked || offline}
                >
                  {draft.awaitingRetry ? "Retry sending" : "Send answer"}
                </Button>
              </div>
            </Card>
          )}
        </div>

        {/* Transcript + coverage */}
        <aside className="flex min-w-0 flex-col gap-4">
          {proctored && proctor && proctorState && <ProctoringPanel ctrl={proctor} state={proctorState} />}
          <Card className="p-4">
            <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">Topics</p>
            {session.coverage.length ? (
              <CoverageList coverage={session.coverage} />
            ) : (
              <p className="text-xs text-muted">The topic plan appears once the interview starts.</p>
            )}
          </Card>
          <Card className="flex min-h-0 flex-col p-4">
            <div className="mb-3 flex items-center">
              <p className="mr-auto text-xs font-medium uppercase tracking-wide text-muted">Conversation</p>
              <button
                type="button"
                className="text-xs text-accent lg:hidden"
                aria-expanded={showTranscript}
                onClick={() => setShowTranscript((v) => !v)}
              >
                {showTranscript ? "Hide" : `Show (${messages.length})`}
              </button>
            </div>
            <div className={cn("max-h-[60vh] overflow-y-auto pr-1", !showTranscript && "hidden lg:block")}>
              <Transcript
                messages={messages}
                currentQuestionId={session.pendingQuestionMessageId}
                speakingMessageId={speaking ? speakingId : null}
                onPlay={(mid) => {
                  if (!voiceMode || (micAllowed(phase) && !micOn)) void controller.play(mid);
                }}
                voiceAvailable={ttsAvailable && !muted}
              />
            </div>
          </Card>
        </aside>
      </div>

      <ConfirmDialog
        open={confirmEnd}
        title="End the interview now?"
        body="The interview will be marked as ended early. Incomplete interviews may not receive a full evaluation."
        confirmLabel="End interview"
        danger
        loading={end.isPending}
        onConfirm={() => end.mutate()}
        onCancel={() => setConfirmEnd(false)}
      />
      {end.isError && <Alert>{errorMessage(end.error)}</Alert>}
    </div>
  );
}

function LiveInterviewRoute() {
  const params = useParams<{ id: string }>();
  return (
    <AppShell bare>
      <LiveInterview id={params?.id ?? ""} />
    </AppShell>
  );
}

export default function LiveInterviewPage() {
  return (
    <Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center p-10 text-sm text-muted" role="status">
          Loading…
        </div>
      }
    >
      <LiveInterviewRoute />
    </Suspense>
  );
}
