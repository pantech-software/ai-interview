"use client";

import { formatRemaining, timerTone } from "@/lib/format";
import type { NetworkStatus } from "@/lib/network";
import type { Session } from "@/lib/types";
import { cn } from "../ui";
import { useRemaining } from "./InterviewProgress";

const dot: Record<NetworkStatus["level"], string> = {
  online: "bg-success",
  degraded: "bg-warning",
  offline: "bg-danger",
};

/** Top bar of the live room: question progress, countdown timer and network status. */
export function RoomStatusBar({ session, network }: { session: Session; network: NetworkStatus }) {
  const active = session.status === "in_progress";
  const remaining = useRemaining(session.endsAt, active);
  const tone = active ? timerTone(remaining) : "normal";
  const pct = session.maxQuestions ? Math.min(100, (session.questionCount / session.maxQuestions) * 100) : 0;

  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
      <div className="flex min-w-40 flex-1 items-center gap-3">
        <span className="whitespace-nowrap text-muted">
          Question <span className="font-medium text-fg">{session.questionCount}</span> / {session.maxQuestions}
        </span>
        <div
          className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2"
          role="progressbar"
          aria-label="Questions asked"
          aria-valuemin={0}
          aria-valuemax={session.maxQuestions}
          aria-valuenow={session.questionCount}
        >
          <div className="h-full rounded-full bg-accent transition-all duration-500" style={{ width: `${pct}%` }} />
        </div>
      </div>
      <span
        className={cn(
          "font-mono tabular-nums",
          tone === "critical" && "text-danger",
          tone === "warning" && "text-warning",
        )}
        aria-label="Time remaining"
        role="timer"
      >
        ⏱ {remaining == null ? `${session.durationMinutes}:00` : formatRemaining(remaining)}
      </span>
      <span className="flex items-center gap-1.5 text-xs text-muted" title={network.detail} role="status">
        <span aria-hidden className={cn("h-2 w-2 rounded-full", dot[network.level])} />
        {network.label}
      </span>
    </div>
  );
}
