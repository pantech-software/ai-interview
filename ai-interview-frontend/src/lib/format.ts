import type { EvaluationStatus, InterviewType, SessionStatus } from "./types";

export const interviewTypeLabel: Record<InterviewType, string> = {
  university_admission: "University admission",
  job: "Job interview",
  technical: "Technical interview",
  visa: "Visa interview",
  general: "General practice",
};

export const languageLabel: Record<string, string> = { en: "English", bn: "Bengali", hi: "Hindi" };

/** Label for an interview type, tolerant of values this build does not know yet. */
export function typeLabel(type: string): string {
  return interviewTypeLabel[type as InterviewType] ?? humanize(type);
}

/** Urgency of the remaining interview time. */
export function timerTone(ms: number | null): "normal" | "warning" | "critical" {
  if (ms == null) return "normal";
  if (ms <= 60_000) return "critical";
  if (ms <= 3 * 60_000) return "warning";
  return "normal";
}

export const statusLabel: Record<SessionStatus, string> = {
  created: "Not started",
  in_progress: "In progress",
  completed: "Completed",
  ended_early: "Ended early",
  abandoned: "Abandoned",
};

export const evaluationLabel: Record<EvaluationStatus, string> = {
  none: "Not evaluated",
  pending: "Evaluation queued",
  running: "Evaluating",
  completed: "Evaluated",
  failed: "Evaluation failed",
  skipped: "Not evaluated (incomplete)",
};

export function humanize(value: string): string {
  return value.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function formatRemaining(ms: number): string {
  if (ms <= 0) return "0:00";
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function scoreTone(score: number | null | undefined): string {
  if (score == null) return "text-muted";
  if (score >= 75) return "text-success";
  if (score >= 50) return "text-warning";
  return "text-danger";
}
