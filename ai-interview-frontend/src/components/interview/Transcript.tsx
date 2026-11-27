"use client";

import { useEffect, useRef } from "react";
import { normalizeMessages } from "@/lib/transcript";
import type { Message } from "@/lib/types";
import { cn } from "../ui";

export interface TranscriptProps {
  messages: readonly Message[];
  currentQuestionId: string | null;
  speakingMessageId?: string | null;
  onPlay?: (messageId: string) => void;
  voiceAvailable?: boolean;
}

/**
 * Renders the authoritative server transcript. Message content is displayed
 * exactly as returned by the backend — never rewritten or generated here.
 */
export function Transcript({
  messages,
  currentQuestionId,
  speakingMessageId,
  onPlay,
  voiceAvailable,
}: TranscriptProps) {
  const ordered = normalizeMessages(messages);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [ordered.length]);

  if (ordered.length === 0) {
    return <p className="text-sm text-muted">No messages yet.</p>;
  }

  return (
    <>
    <ol className="flex flex-col gap-4" aria-label="Interview transcript" aria-live="polite">
      {ordered.map((m) => {
        const interviewer = m.role === "interviewer";
        const isCurrent = m.id === currentQuestionId;
        return (
          <li
            key={m.id}
            data-testid="transcript-message"
            data-message-id={m.id}
            data-current={isCurrent || undefined}
            className={cn("flex", interviewer ? "justify-start" : "justify-end")}
          >
            <div
              className={cn(
                "max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed",
                interviewer
                  ? "border border-line bg-surface"
                  : "bg-accent text-accent-fg",
                isCurrent && "ring-2 ring-accent/50",
              )}
            >
              <div
                className={cn(
                  "mb-1 flex items-center gap-2 text-xs",
                  interviewer ? "text-muted" : "text-accent-fg/80",
                )}
              >
                <span className="font-medium">{interviewer ? "Interviewer" : "You"}</span>
                {interviewer && m.questionNumber != null && (
                  <span>
                    · Q{m.questionNumber}
                    {m.kind === "follow_up" ? " (follow-up)" : ""}
                  </span>
                )}
                {m.kind === "closing" && <span>· Closing</span>}
                {!interviewer && m.inputMode === "voice" && <span>· spoken</span>}
                {interviewer && voiceAvailable && onPlay && (
                  <button
                    type="button"
                    onClick={() => onPlay(m.id)}
                    className="ml-auto rounded px-1.5 py-0.5 hover:bg-surface-2"
                    aria-label="Play this message"
                  >
                    {speakingMessageId === m.id ? "Speaking…" : "Play"}
                  </button>
                )}
              </div>
              <p data-testid="message-content" className="whitespace-pre-wrap">
                {m.content}
              </p>
            </div>
          </li>
        );
      })}
    </ol>
    <div ref={endRef} />
    </>
  );
}
