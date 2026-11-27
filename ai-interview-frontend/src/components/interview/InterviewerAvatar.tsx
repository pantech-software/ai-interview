"use client";

import { motion } from "framer-motion";
import { cn } from "../ui";

export type AvatarState = "idle" | "speaking" | "thinking" | "listening";

/**
 * The AI interviewer's avatar: the user's generated avatar image when one exists,
 * otherwise a neutral gradient figure. Animates subtly with the interviewer's state.
 */
export function InterviewerAvatar({
  imageUrl,
  state,
  size = 112,
}: {
  imageUrl: string | null;
  state: AvatarState;
  size?: number;
}) {
  const speaking = state === "speaking";
  const thinking = state === "thinking";
  return (
    <div className="relative" style={{ width: size, height: size }}>
      {/* Pulsing halo while speaking / rotating ring while thinking */}
      <motion.span
        aria-hidden
        className="absolute inset-0 rounded-full bg-accent/25"
        animate={speaking ? { scale: [1, 1.18, 1], opacity: [0.6, 0.15, 0.6] } : { scale: 1, opacity: 0 }}
        transition={speaking ? { duration: 1.4, repeat: Infinity, ease: "easeInOut" } : { duration: 0.3 }}
      />
      <motion.span
        aria-hidden
        className={cn(
          "absolute -inset-1 rounded-full border-2 border-transparent",
          thinking && "border-t-accent border-r-accent/40",
        )}
        animate={thinking ? { rotate: 360 } : { rotate: 0 }}
        transition={thinking ? { duration: 1.2, repeat: Infinity, ease: "linear" } : { duration: 0.2 }}
      />
      <motion.div
        className="relative h-full w-full overflow-hidden rounded-full border border-line bg-surface shadow-lg"
        animate={speaking ? { scale: [1, 1.025, 1] } : { scale: 1 }}
        transition={speaking ? { duration: 0.7, repeat: Infinity } : { duration: 0.2 }}
      >
        {imageUrl ? (
          // Blob URL from the authenticated avatar endpoint; next/image cannot optimise it.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={imageUrl} alt="AI interviewer" className="h-full w-full object-cover" />
        ) : (
          <svg viewBox="0 0 120 120" role="img" aria-label="AI interviewer" className="h-full w-full">
            <defs>
              <linearGradient id="av-bg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.9" />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.35" />
              </linearGradient>
            </defs>
            <rect width="120" height="120" fill="url(#av-bg)" />
            <circle cx="60" cy="48" r="20" fill="var(--surface)" opacity="0.95" />
            <path d="M22 112c4-22 20-34 38-34s34 12 38 34" fill="var(--surface)" opacity="0.95" />
          </svg>
        )}
      </motion.div>
      {state === "listening" && (
        <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 rounded-full bg-danger px-2 py-0.5 text-[10px] font-medium text-white">
          Listening
        </span>
      )}
    </div>
  );
}
