"use client";

import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import { AudioMeter } from "@/lib/audioMeter";
import { VoicePlayback, type PlaybackState } from "@/lib/voicePlayback";

/**
 * Interviewer voice playback for one session. Audio is always synthesised by the backend
 * from the stored message (POST /voice/tts with the message id), so speech matches the
 * transcript exactly. When `meter` is given, playback is routed through it for the waveform.
 */
export function useVoicePlayback(sessionId: string, meter?: AudioMeter) {
  const controller = useMemo(
    () =>
      new VoicePlayback({
        fetchAudio: (messageId, signal) => api.tts(sessionId, messageId, signal),
        onAudioCreated: (audio) => {
          if (meter && typeof HTMLMediaElement !== "undefined" && audio instanceof HTMLMediaElement) {
            meter.attachElement(audio);
          }
        },
      }),
    [sessionId, meter],
  );

  const [state, setState] = useState<PlaybackState>("idle");
  const [messageId, setMessageId] = useState<string | null>(null);

  useEffect(() => {
    const unsub = controller.subscribe((s, id) => {
      setState(s);
      setMessageId(id);
      if (s !== "playing" && s !== "loading") meter?.detach("element");
    });
    return () => {
      unsub();
      controller.dispose();
    };
  }, [controller, meter]);

  return { controller, state, messageId };
}
