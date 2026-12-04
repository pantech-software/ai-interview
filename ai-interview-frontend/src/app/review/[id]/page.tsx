"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { Suspense, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { RequireReviewer, formatDateTime, formatOffset } from "@/components/proctoring/RequireReviewer";
import { ReviewPlayer, type SeekRequest } from "@/components/proctoring/ReviewPlayer";
import { Alert, Badge, Button, Card, Select, Spinner, Textarea, cn } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { typeLabel } from "@/lib/format";
import { reviewApi } from "@/lib/proctoring/api";
import { locateEvent, toPlayable } from "@/lib/proctoring/timeline";
import {
  EVENT_LABEL,
  type EventReviewStatus,
  type ProctoringEvent,
  type ReviewDetail,
  type SessionReviewStatus,
} from "@/lib/proctoring/types";
import { useAuthStore } from "@/stores/auth";

const STATUS_STYLE: Record<EventReviewStatus, string> = {
  pending: "text-muted",
  reviewed: "text-accent",
  confirmed: "text-danger",
  dismissed: "text-success",
};
const STATUS_LABEL: Record<EventReviewStatus, string> = {
  pending: "Pending review",
  reviewed: "Reviewed",
  confirmed: "Confirmed by reviewer",
  dismissed: "Dismissed",
};
const SOURCE_LABEL = { model: "Model detection", browser: "Browser event", server: "Escalation rule" } as const;

const pct = (v: number | null) => (v == null ? "n/a" : `${Math.round(v * 100)}%`);

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function EventRow({
  event,
  selected,
  snapshotUrl,
  locatable,
  onJump,
  onReviewed,
}: {
  event: ProctoringEvent;
  selected: boolean;
  snapshotUrl: string | undefined;
  locatable: boolean;
  onJump: () => void;
  onReviewed: (e: ProctoringEvent) => void;
}) {
  const [note, setNote] = useState("");
  const [enlarged, setEnlarged] = useState(false);
  const update = useMutation({
    mutationFn: (status: EventReviewStatus) => reviewApi.updateEvent(event.id, { status, note: note.trim() || undefined }),
    onSuccess: (e) => {
      setNote("");
      onReviewed(e);
    },
  });
  const red = event.severity === "red";
  return (
    <li
      id={`event-${event.id}`}
      className={cn("rounded-lg border p-3", red ? "border-danger/40" : "border-warning/40", selected && "ring-2 ring-accent")}
    >
      <div className="flex flex-wrap items-start gap-3">
        {snapshotUrl && (
          <button type="button" onClick={() => setEnlarged((v) => !v)} className="shrink-0" aria-label="Enlarge evidence snapshot">
            {/* Signed, short-lived URL; never public. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={snapshotUrl} alt={`Evidence keyframe: ${EVENT_LABEL[event.type]}`} className={cn("rounded border border-line object-cover", enlarged ? "w-full max-w-md" : "h-16 w-24")} />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge className={red ? "border-danger bg-danger text-white" : "border-warning/40 text-warning"}>{red ? "RED ALERT" : "WARNING"}</Badge>
            <span className="font-medium">{EVENT_LABEL[event.type]}</span>
            <span className={cn("text-xs", STATUS_STYLE[event.reviewStatus])}>{STATUS_LABEL[event.reviewStatus]}</span>
          </div>
          <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs text-muted sm:grid-cols-3">
            <div><dt className="inline">Time: </dt><dd className="inline text-fg">{formatDateTime(event.startedAt)}</dd></div>
            <div><dt className="inline">Video: </dt><dd className="inline text-fg">{formatOffset(event.videoOffsetMs)}</dd></div>
            <div><dt className="inline">Confidence: </dt><dd className="inline text-fg">{pct(event.confidence)}</dd></div>
            <div><dt className="inline">Duration: </dt><dd className="inline text-fg">{event.durationMs != null ? formatOffset(event.durationMs) : "ongoing / n/a"}</dd></div>
            <div><dt className="inline">Occurrence: </dt><dd className="inline text-fg">#{event.occurrence}</dd></div>
            <div><dt className="inline">Source: </dt><dd className="inline text-fg">{SOURCE_LABEL[event.source]}</dd></div>
          </dl>
          {event.details && Object.keys(event.details).length > 0 && (
            <details className="mt-1 text-xs">
              <summary className="cursor-pointer text-muted">Detection details</summary>
              <pre className="mt-1 overflow-x-auto rounded bg-surface-2 p-2 text-[11px]">{JSON.stringify(event.details, null, 2)}</pre>
            </details>
          )}
          {event.reviewHistory.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs text-muted">
              {event.reviewHistory.map((h, i) => (
                <li key={i}>
                  {formatDateTime(h.at)}: {h.reviewerName || "Reviewer"} marked <strong>{STATUS_LABEL[h.status]}</strong>
                  {h.note ? `: “${h.note}”` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>
        <Button variant="secondary" className="px-3 py-1 text-xs" onClick={onJump} disabled={!locatable}>
          ▶ Jump to video
        </Button>
      </div>
      {selected && (
        <div className="mt-3 flex flex-col gap-2 border-t border-line pt-3">
          <Textarea rows={2} placeholder="Reviewer note (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={4000} />
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" className="px-3 py-1 text-xs" loading={update.isPending && update.variables === "reviewed"} onClick={() => update.mutate("reviewed")}>Mark reviewed</Button>
            <Button variant="danger" className="px-3 py-1 text-xs" loading={update.isPending && update.variables === "confirmed"} onClick={() => update.mutate("confirmed")}>Confirm</Button>
            <Button variant="secondary" className="px-3 py-1 text-xs" loading={update.isPending && update.variables === "dismissed"} onClick={() => update.mutate("dismissed")}>Dismiss</Button>
          </div>
          {update.isError && <Alert>{errorMessage(update.error)}</Alert>}
        </div>
      )}
    </li>
  );
}

function ReviewDetailView({ id }: { id: string }) {
  const qc = useQueryClient();
  const isAdmin = useAuthStore((s) => s.user?.role === "admin");
  const detail = useQuery({ queryKey: ["review", id], queryFn: () => reviewApi.detail(id), staleTime: Infinity, refetchOnWindowFocus: false });
  const mediaDeleted = !!detail.data?.proctoring.mediaDeletedAt;
  const media = useQuery({
    queryKey: ["review-media", id],
    queryFn: () => reviewApi.media(id),
    enabled: !!detail.data && !mediaDeleted,
    // Signed URLs are short-lived: refresh well before they expire.
    refetchInterval: (q) => (q.state.data ? Math.max(30_000, Date.parse(q.state.data.expiresAt) - Date.now() - 60_000) : false),
    refetchOnWindowFocus: false,
  });
  const [severity, setSeverity] = useState<"all" | "red" | "warning">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | EventReviewStatus>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [seek, setSeek] = useState<SeekRequest | null>(null);
  const [noteText, setNoteText] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const patchDetail = (fn: (d: ReviewDetail) => ReviewDetail) => qc.setQueryData<ReviewDetail>(["review", id], (d) => (d ? fn(d) : d));

  const addNote = useMutation({
    mutationFn: () => reviewApi.addNote(id, { text: noteText.trim() }),
    onSuccess: (note) => {
      setNoteText("");
      patchDetail((d) => ({ ...d, notes: [...d.notes, note] }));
    },
  });
  const setReview = useMutation({
    mutationFn: (s: SessionReviewStatus) => reviewApi.setReviewStatus(id, s),
    onSuccess: (r) => {
      patchDetail((d) => ({ ...d, proctoring: { ...d.proctoring, reviewStatus: r.reviewStatus } }));
      void qc.invalidateQueries({ queryKey: ["review-sessions"] });
    },
  });
  const exportReport = useMutation({
    mutationFn: async (format: "json" | "csv") => download(await reviewApi.exportReport(id, format), `proctoring-report-${id}.${format}`),
  });
  const del = useMutation({
    mutationFn: () => reviewApi.deleteMedia(id),
    onSuccess: () => {
      setConfirmDelete(false);
      void qc.invalidateQueries({ queryKey: ["review", id] });
      void qc.invalidateQueries({ queryKey: ["review-sessions"] });
    },
  });

  const playable = useMemo(() => toPlayable(detail.data?.segments ?? []), [detail.data?.segments]);
  const urls = useMemo(() => Object.fromEntries((media.data?.segments ?? []).map((s) => [s.id, s.url])), [media.data]);
  const events = useMemo(
    () =>
      (detail.data?.events ?? []).filter(
        (e) => (severity === "all" || e.severity === severity) && (statusFilter === "all" || e.reviewStatus === statusFilter),
      ),
    [detail.data?.events, severity, statusFilter],
  );

  if (detail.isPending) return <p className="text-sm text-muted"><Spinner className="mr-2" /> Loading…</p>;
  if (detail.isError || !detail.data) return <Alert>{errorMessage(detail.error, "Could not load this interview.")}</Alert>;
  const d = detail.data;

  const jump = (e: ProctoringEvent) => {
    setSelected(e.id);
    const pos = locateEvent(e, playable);
    if (pos) setSeek({ segmentId: pos.segmentId, offsetMs: pos.offsetMs, nonce: Date.now() });
  };

  const counts = {
    red: d.events.filter((e) => e.severity === "red").length,
    warning: d.events.filter((e) => e.severity === "warning").length,
    pending: d.events.filter((e) => e.reviewStatus === "pending").length,
  };

  return (
    <div className="flex flex-col gap-4">
      <Link href="/review" className="text-sm text-accent hover:underline">← All proctored interviews</Link>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start gap-3">
          <div className="mr-auto">
            <h1 className="text-xl font-semibold">{d.candidate?.name ?? "Unknown candidate"}</h1>
            <p className="text-sm text-muted">
              {d.candidate?.email ?? "guest account"} · {d.session.config.title || d.session.config.subject} ·{" "}
              {typeLabel(d.session.config.interviewType)} · {d.session.status.replace("_", " ")}
            </p>
            <p className="text-xs text-muted">
              Interview {formatDateTime(d.session.startedAt)} → {formatDateTime(d.session.completedAt)} · Consent given{" "}
              {formatDateTime(d.proctoring.consent.acceptedAt)} (v{d.proctoring.consent.version})
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge className="border-danger bg-danger text-white">{counts.red} RED</Badge>
            <Badge className="border-warning/40 text-warning">{counts.warning} warnings</Badge>
            <Badge>{counts.pending} pending review</Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-2">
            Review status
            <Select
              className="w-auto py-1 text-sm"
              value={d.proctoring.reviewStatus}
              onChange={(e) => setReview.mutate(e.target.value as SessionReviewStatus)}
              disabled={setReview.isPending}
            >
              <option value="pending">Not reviewed</option>
              <option value="in_review">In review</option>
              <option value="reviewed">Reviewed</option>
            </Select>
          </label>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => exportReport.mutate("csv")} loading={exportReport.isPending && exportReport.variables === "csv"}>Export CSV</Button>
            <Button variant="secondary" onClick={() => exportReport.mutate("json")} loading={exportReport.isPending && exportReport.variables === "json"}>Export JSON</Button>
            <Button variant="secondary" onClick={() => window.print()}>Print</Button>
            {isAdmin && !mediaDeleted && (
              <Button variant="danger" onClick={() => setConfirmDelete(true)}>Delete recording</Button>
            )}
          </div>
        </div>
        {(exportReport.isError || setReview.isError) && <Alert>{errorMessage(exportReport.error ?? setReview.error)}</Alert>}
        <p className="rounded-lg bg-surface-2 px-3 py-2 text-xs text-muted">{d.disclaimer}</p>
      </Card>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_420px]">
        <Card className="flex min-w-0 flex-col gap-3">
          <h2 className="font-medium">Recording</h2>
          {mediaDeleted ? (
            <Alert tone="info">Recording and evidence were deleted on {formatDateTime(d.proctoring.mediaDeletedAt)} ({d.proctoring.mediaDeletedReason}).</Alert>
          ) : media.isError ? (
            <Alert>{errorMessage(media.error, "Could not authorize playback.")}</Alert>
          ) : media.isPending ? (
            <p className="text-sm text-muted"><Spinner className="mr-2" /> Authorizing playback…</p>
          ) : (
            <ReviewPlayer
              segments={playable}
              urls={urls}
              events={events}
              seek={seek}
              selectedEventId={selected}
              onSelectEvent={jump}
              onMediaError={() => void media.refetch()}
              notSeekable={d.segments.some((s) => s.playable && !s.seekable)}
            />
          )}
          {d.segments.some((s) => s.status === "partial" || s.status === "failed" || s.status === "recording" || s.status === "finalizing") && (
            <ul className="text-xs text-warning">
              {d.segments.filter((s) => s.status !== "ready" && s.status !== "deleted").map((s) => (
                <li key={s.id}>
                  Part {s.index + 1}: {s.status}
                  {s.missingChunks.length ? `, ${s.missingChunks.length} piece(s) missing (upload interrupted)` : ""}
                  {s.endReason ? ` · ended: ${s.endReason.replace(/_/g, " ")}` : ""}
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-muted">
            Monitoring models on the candidate&apos;s device: {d.proctoring.client?.faceModel ?? "not reported"}; {d.proctoring.client?.objectModel ?? "not reported"}.
          </p>
        </Card>

        <Card className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="mr-auto font-medium">Alert timeline</h2>
            <Select aria-label="Filter by severity" className="w-auto py-0.5 text-xs" value={severity} onChange={(e) => setSeverity(e.target.value as typeof severity)}>
              <option value="all">All alerts</option>
              <option value="red">RED alerts</option>
              <option value="warning">Warnings</option>
            </Select>
            <Select aria-label="Filter by review status" className="w-auto py-0.5 text-xs" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}>
              <option value="all">Any status</option>
              <option value="pending">Pending</option>
              <option value="reviewed">Reviewed</option>
              <option value="confirmed">Confirmed</option>
              <option value="dismissed">Dismissed</option>
            </Select>
          </div>
          {events.length === 0 ? (
            <p className="text-sm text-muted">{d.events.length ? "No alerts match the filter." : "No alerts were raised during this interview."}</p>
          ) : (
            <ol className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto pr-1">
              {events.map((e) => (
                <EventRow
                  key={e.id}
                  event={e}
                  selected={selected === e.id}
                  snapshotUrl={media.data?.snapshots[e.id]}
                  locatable={!mediaDeleted && !!locateEvent(e, playable)}
                  onJump={() => jump(e)}
                  onReviewed={(updated) => patchDetail((x) => ({ ...x, events: x.events.map((ev) => (ev.id === updated.id ? updated : ev)) }))}
                />
              ))}
            </ol>
          )}
        </Card>
      </div>

      <Card className="flex flex-col gap-3">
        <h2 className="font-medium">Reviewer notes</h2>
        {d.notes.length ? (
          <ul className="space-y-2 text-sm">
            {d.notes.map((n) => (
              <li key={n.id} className="rounded-lg bg-surface-2 px-3 py-2">
                <p className="whitespace-pre-wrap">{n.text}</p>
                <p className="mt-1 text-xs text-muted">
                  {n.authorName || "Reviewer"} · {formatDateTime(n.createdAt)}
                  {n.eventId ? ` · on alert ${EVENT_LABEL[d.events.find((e) => e.id === n.eventId)?.type ?? "face_missing"]}` : ""}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">No notes yet.</p>
        )}
        <Textarea rows={3} maxLength={4000} placeholder="Add a note for this interview…" value={noteText} onChange={(e) => setNoteText(e.target.value)} />
        <Button className="self-end" disabled={!noteText.trim()} loading={addNote.isPending} onClick={() => addNote.mutate()}>Add note</Button>
        {addNote.isError && <Alert>{errorMessage(addNote.error)}</Alert>}
      </Card>

      <Card>
        <details>
          <summary className="cursor-pointer text-sm font-medium">Access log ({d.accessLog.length})</summary>
          <ul className="mt-2 space-y-0.5 text-xs text-muted">
            {d.accessLog.map((a, i) => (
              <li key={i}>
                {formatDateTime(a.at)}: {a.reviewerName} ({a.role}) {a.action.replace(/_/g, " ")}
                {a.targetId ? ` · ${a.targetId}` : ""}
              </li>
            ))}
          </ul>
        </details>
      </Card>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete the recording and evidence?"
        body="The video recording and all evidence snapshots of this interview are permanently deleted from storage. Alert metadata, notes and the access log are kept. This cannot be undone."
        confirmLabel="Delete permanently"
        danger
        loading={del.isPending}
        onConfirm={() => del.mutate()}
        onCancel={() => setConfirmDelete(false)}
      />
      {del.isError && <Alert>{errorMessage(del.error)}</Alert>}
    </div>
  );
}

function Route() {
  const params = useParams<{ id: string }>();
  return (
    <AppShell wide>
      <RequireReviewer>
        <ReviewDetailView id={params?.id ?? ""} />
      </RequireReviewer>
    </AppShell>
  );
}

export default function ReviewDetailPage() {
  return (
    <Suspense fallback={<div className="p-10 text-sm text-muted" role="status">Loading…</div>}>
      <Route />
    </Suspense>
  );
}
