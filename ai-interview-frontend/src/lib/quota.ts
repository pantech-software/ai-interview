import type { InterviewQuota } from "./types";

/** "4h 12m" / "35m" until the server-side reset. */
export function timeUntil(iso: string, now = Date.now()): string {
  const mins = Math.max(1, Math.ceil((new Date(iso).getTime() - now) / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h${m ? ` ${m}m` : ""}` : `${m}m`;
}

/** The reset moment in the viewer's own clock, e.g. "5:30 AM". */
function localTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  } catch {
    return new Date(iso).toISOString().slice(11, 16);
  }
}

export interface QuotaSummary {
  /** Headline, e.g. "3 of 5 interviews left today". */
  title: string;
  /** Reset time and any next step. */
  detail: string;
  tone: "info" | "warning" | "danger";
  exhausted: boolean;
}

export function summarizeQuota(q: InterviewQuota, now = Date.now()): QuotaSummary {
  const reset = `Resets at 00:00 ${q.timezone} (${localTime(q.resetsAt)} your time, in ${timeUntil(q.resetsAt, now)}).`;
  const plural = (n: number) => `${n} interview${n === 1 ? "" : "s"}`;
  if (q.remaining <= 0) {
    const why =
      q.limitedBy === "network"
        ? "The daily guest limit for your network has been reached."
        : q.limit === 0
          ? "Creating interviews is not available for this account right now."
          : `You have used all ${plural(q.limit)} for today.`;
    const next = q.accountType === "guest" ? " Create a free account to get a higher daily limit." : "";
    return { title: "Daily interview limit reached", detail: `${why} ${reset}${next}`, tone: "danger", exhausted: true };
  }
  return {
    title: `${q.remaining} of ${plural(q.limit)} left today`,
    detail: `${q.accountType === "guest" ? "Guest" : "Account"} limit. ${reset}`,
    tone: q.remaining === 1 ? "warning" : "info",
    exhausted: false,
  };
}
