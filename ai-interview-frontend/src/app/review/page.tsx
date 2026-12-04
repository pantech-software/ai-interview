"use client";

import Link from "next/link";
import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { RequireReviewer, formatDateTime, formatOffset } from "@/components/proctoring/RequireReviewer";
import { Alert, Badge, Button, Card, Input, PageHeader, Select, Spinner, cn } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { typeLabel } from "@/lib/format";
import { reviewApi } from "@/lib/proctoring/api";
import { useAuthStore } from "@/stores/auth";

const REVIEW_LABEL = { pending: "Not reviewed", in_review: "In review", reviewed: "Reviewed" } as const;

function ReviewList() {
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState({ q: "", from: "", to: "", severity: "", reviewStatus: "", status: "finished" as "finished" | "all" });
  const [draft, setDraft] = useState(applied);
  const [page, setPage] = useState(1);
  const limit = 20;
  const isAdmin = useAuthStore((s) => s.user?.role === "admin");

  const list = useQuery({
    queryKey: ["review-sessions", applied, page],
    queryFn: () =>
      reviewApi.list({
        q: applied.q || undefined,
        // Date inputs are local calendar days: from = start of day, to = end of day.
        from: applied.from ? new Date(`${applied.from}T00:00:00`).toISOString() : undefined,
        to: applied.to ? new Date(`${applied.to}T23:59:59.999`).toISOString() : undefined,
        severity: applied.severity || undefined,
        reviewStatus: applied.reviewStatus || undefined,
        status: applied.status,
        page,
        limit,
      }),
    placeholderData: keepPreviousData,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setApplied({ ...draft, q });
    setPage(1);
  };

  return (
    <>
      <PageHeader
        title="Proctoring review"
        subtitle="Monitored interviews, their recordings and alerts. Alerts are indicators for human review, not decisions."
        actions={isAdmin ? <Link href="/review/users" className="text-sm text-accent underline">Manage reviewer roles</Link> : undefined}
      />
      <Card className="mb-4">
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6" role="search">
          <label className="flex flex-col gap-1 text-xs font-medium lg:col-span-2">
            Candidate name or email
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium">
            From
            <Input type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium">
            To
            <Input type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium">
            Alerts
            <Select value={draft.severity} onChange={(e) => setDraft({ ...draft, severity: e.target.value })}>
              <option value="">Any</option>
              <option value="red">Has RED alerts</option>
              <option value="warning">Has warnings</option>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium">
            Review status
            <Select value={draft.reviewStatus} onChange={(e) => setDraft({ ...draft, reviewStatus: e.target.value })}>
              <option value="">Any</option>
              <option value="pending">Not reviewed</option>
              <option value="in_review">In review</option>
              <option value="reviewed">Reviewed</option>
            </Select>
          </label>
          <label className="flex items-center gap-2 text-xs lg:col-span-4">
            <input
              type="checkbox"
              checked={draft.status === "all"}
              onChange={(e) => setDraft({ ...draft, status: e.target.checked ? "all" : "finished" })}
            />
            Include interviews that are still in progress
          </label>
          <Button type="submit" className="lg:col-span-2">Search</Button>
        </form>
      </Card>

      {list.isError && <Alert>{errorMessage(list.error, "Could not load interviews.")}</Alert>}
      {list.isPending ? (
        <p className="text-sm text-muted"><Spinner className="mr-2" /> Loading…</p>
      ) : list.data && list.data.items.length === 0 ? (
        <Card><p className="text-sm text-muted">No proctored interviews match these filters.</p></Card>
      ) : list.data ? (
        <Card className="overflow-x-auto p-0">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
              <tr>
                <th className="px-4 py-2 font-medium">Candidate</th>
                <th className="px-4 py-2 font-medium">Interview</th>
                <th className="px-4 py-2 font-medium">Date</th>
                <th className="px-4 py-2 font-medium">Recording</th>
                <th className="px-4 py-2 font-medium">Alerts</th>
                <th className="px-4 py-2 font-medium">Review</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((it) => (
                <tr key={it.sessionId} className="border-b border-line last:border-0 hover:bg-surface-2">
                  <td className="px-4 py-2.5">
                    <Link href={`/review/${it.sessionId}`} className="font-medium text-accent hover:underline">
                      {it.candidate.name}
                    </Link>
                    <div className="text-xs text-muted">{it.candidate.email ?? (it.candidate.isGuest ? "guest account" : "—")}</div>
                  </td>
                  <td className="px-4 py-2.5">
                    <div>{it.interview?.title || it.interview?.subject || "—"}</div>
                    <div className="text-xs text-muted">
                      {it.interview ? `${typeLabel(it.interview.interviewType as never)} · ${it.interview.status.replace("_", " ")}` : ""}
                    </div>
                  </td>
                  <td className="px-4 py-2.5 text-xs">{formatDateTime(it.interview?.startedAt ?? it.createdAt)}</td>
                  <td className="px-4 py-2.5 text-xs">
                    {it.mediaDeleted ? (
                      <span className="text-muted">Deleted</span>
                    ) : (
                      <>
                        {formatOffset(it.recording.durationMs)} · {it.recording.segments} segment{it.recording.segments === 1 ? "" : "s"}
                        {it.recording.statuses.some((s) => s === "partial" || s === "failed") && <span className="ml-1 text-warning">(incomplete)</span>}
                      </>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex flex-wrap gap-1">
                      <Badge className={cn(it.counts.red > 0 && "border-danger/40 bg-danger text-white")}>{it.counts.red} red</Badge>
                      <Badge className={cn(it.counts.warning > 0 && "border-warning/40 text-warning")}>{it.counts.warning} warning</Badge>
                    </div>
                    {it.counts.pendingReview > 0 && <div className="mt-1 text-xs text-muted">{it.counts.pendingReview} to review</div>}
                  </td>
                  <td className="px-4 py-2.5 text-xs">{REVIEW_LABEL[it.reviewStatus]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : null}

      {list.data && list.data.total > limit && (
        <div className="mt-4 flex items-center justify-end gap-2 text-sm">
          <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
          <span className="text-muted">Page {page} of {Math.ceil(list.data.total / limit)}</span>
          <Button variant="secondary" disabled={page * limit >= list.data.total} onClick={() => setPage((p) => p + 1)}>Next</Button>
        </div>
      )}
    </>
  );
}

export default function ReviewPage() {
  return (
    <AppShell wide>
      <RequireReviewer>
        <ReviewList />
      </RequireReviewer>
    </AppShell>
  );
}
