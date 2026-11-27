"use client";

import Link from "next/link";
import { evaluationLabel, formatDate, humanize, scoreTone, statusLabel, typeLabel } from "@/lib/format";
import type { Session } from "@/lib/types";
import { Badge, cn } from "./ui";

export function sessionHref(s: Session) {
  return s.evaluationStatus === "completed" ? `/interviews/${s.id}/report` : `/interviews/${s.id}`;
}

export function SessionRow({ session: s }: { session: Session }) {
  return (
    <li>
      <Link
        href={sessionHref(s)}
        className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-line bg-surface px-4 py-3 hover:bg-surface-2"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{s.config.title || s.config.subject}</p>
          <p className="text-xs text-muted">
            {typeLabel(s.config.interviewType)} · {humanize(s.config.difficulty)} · {formatDate(s.createdAt)}
          </p>
        </div>
        <Badge>{statusLabel[s.status] ?? s.status}</Badge>
        {s.status !== "created" && s.status !== "in_progress" && (
          <span className="text-xs text-muted">{evaluationLabel[s.evaluationStatus]}</span>
        )}
        <span className={cn("w-12 text-right font-semibold", scoreTone(s.overallScore))}>
          {s.overallScore != null ? Math.round(s.overallScore) : "—"}
        </span>
      </Link>
    </li>
  );
}
