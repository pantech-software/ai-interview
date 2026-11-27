"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  SpeechCapture,
  browserRecognitionFactory,
  type CaptureError,
  type CaptureStatus,
} from "@/lib/speechCapture";

export interface UseSpeechCaptureOptions {
  lang: string;
  silenceMs: number;
  /** The full final transcript of one spoken answer. */
  onComplete: (text: string) => void;
  onError?: (error: CaptureError) => void;
}

/** React binding for SpeechCapture: one microphone session at a time, live transcript state. */
export function useSpeechCapture({ lang, silenceMs, onComplete, onError }: UseSpeechCaptureOptions) {
  const [supported, setSupported] = useState(false);
  const [status, setStatus] = useState<CaptureStatus>("idle");
  const [transcript, setTranscript] = useState({ final: "", interim: "" });
  const [error, setError] = useState<CaptureError | null>(null);
  const handlers = useRef({ onComplete, onError });
  useEffect(() => {
    handlers.current = { onComplete, onError };
  });

  const captureRef = useRef<SpeechCapture | null>(null);
  useEffect(() => {
    const factory = browserRecognitionFactory();
    // Feature detection must run on the client only.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSupported(!!factory);
    if (!factory) return;
    const capture = new SpeechCapture({
      createRecognition: factory,
      lang,
      silenceMs,
      onStatus: setStatus,
      onTranscript: setTranscript,
      onComplete: (text) => handlers.current.onComplete(text),
      onError: (err) => {
        setError(err);
        handlers.current.onError?.(err);
      },
    });
    captureRef.current = capture;
    return () => {
      capture.dispose();
      captureRef.current = null;
    };
    // The instance lives for the page; lang/silence changes are applied via configure().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    captureRef.current?.configure({ lang, silenceMs });
  }, [lang, silenceMs]);

  const start = useCallback(() => {
    const c = captureRef.current;
    if (!c) return false;
    setError(null);
    setTranscript({ final: "", interim: "" });
    return c.start();
  }, []);
  const finish = useCallback(() => captureRef.current?.finish(), []);
  const cancel = useCallback(() => {
    captureRef.current?.cancel();
    setTranscript({ final: "", interim: "" });
  }, []);
  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    status,
    active: status !== "idle",
    transcript,
    error,
    start,
    finish,
    cancel,
    clearError,
  };
}

export type SpeechCaptureApi = ReturnType<typeof useSpeechCapture>;
