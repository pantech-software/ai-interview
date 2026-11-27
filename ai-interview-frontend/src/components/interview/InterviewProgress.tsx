"use client";

import { useEffect, useState } from "react";
import { formatRemaining } from "@/lib/format";
import type { CoverageStatus, Session } from "@/lib/types";
import { cn } from "../ui";

const chip: Record<CoverageStatus, string> = {
  pending: "border-line text-muted",
  in_progress: "border-accent text-accent bg-accent-soft",
  covered: "border-success/50 text-success",
  skipped: "border-line text-muted line-through",
};

export function useRemaining(endsAt: string | null, active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !endsAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active, endsAt]);
  if (!endsAt) return null;
  return Math.max(0, Date.parse(endsAt) - now);
}

export function InterviewProgress({ session }: { session: Session }) {
  const active = session.status === "in_progress";
  const remaining = useRemaining(session.endsAt, active);
  const pct = session.maxQuestions
    ? Math.min(100, Math.round((session.questionCount / session.maxQuestions) * 100))
    : 0;

  return (
    <section aria-label="Interview progress" className="flex flex-col gap-4">
      <div>
        <div className="mb-1 flex justify-between text-xs text-muted">
          <span>
            Question {session.questionCount} of {session.maxQuestions}
          </span>
          <span>{pct}%</span>
        </div>
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-surface-2"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={session.maxQuestions}
          aria-valuenow={session.questionCount}
          aria-label="Questions asked"
        >
          <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
        </div>
      </div>
      <div className="flex justify-between text-sm">
        <span className="text-muted">Time remaining</span>
        <span
          className={cn(
            "font-mono",
            remaining != null && remaining < 60_000 && active ? "text-danger" : "",
          )}
        >
          {remaining == null ? `${session.durationMinutes}:00` : formatRemaining(remaining)}
        </span>
      </div>
      {session.coverage.length > 0 && (
        <div>
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">Topics</p>
          <ul className="flex flex-wrap gap-1.5">
            {session.coverage.map((t) => (
              <li
                key={t.id}
                className={cn("rounded-full border px-2.5 py-0.5 text-xs", chip[t.status])}
                title={t.status.replace("_", " ")}
              >
                {t.title}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** Topic coverage chips (statuses come from the backend's coverage plan). */
export function CoverageList({ coverage }: { coverage: Session["coverage"] }) {
  if (coverage.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Topic coverage">
      {coverage.map((t) => (
        <li
          key={t.id}
          className={cn("rounded-full border px-2.5 py-0.5 text-xs", chip[t.status])}
          title={t.status.replace("_", " ")}
        >
          {t.title}
        </li>
      ))}
    </ul>
  );
}
