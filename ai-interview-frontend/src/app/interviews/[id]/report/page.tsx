"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, Suspense } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { AppShell } from "@/components/AppShell";
import { Alert, Badge, Button, Card, PageHeader, Spinner, cn } from "@/components/ui";
import { qk, useSessionDetail } from "@/hooks/queries";
import { useSessionSocket } from "@/hooks/useSessionSocket";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { evaluationLabel, formatDate, scoreTone, typeLabel } from "@/lib/format";
import type { Report } from "@/lib/types";

const DIMENSIONS: { key: keyof Report["dimensions"]; label: string }[] = [
  { key: "communication", label: "Communication" },
  { key: "relevance", label: "Answer relevance" },
  { key: "completeness", label: "Completeness" },
  { key: "subjectUnderstanding", label: "Subject understanding" },
  { key: "criticalThinking", label: "Critical thinking" },
];

function List({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return (
    <Card>
      <h2 className="mb-3 font-medium">{title}</h2>
      {items.length === 0 ? (
        <p className="text-sm text-muted">{empty}</p>
      ) : (
        <ul className="list-disc space-y-1.5 pl-5 text-sm">
          {items.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function ReportView({ report }: { report: Report }) {
  return (
    <div className="flex flex-col gap-6">
      {report.isPartial && (
        <Alert tone="warning">This evaluation is based on an incomplete interview, so some scores may be less reliable.</Alert>
      )}
      <div className="grid gap-6 md:grid-cols-[220px_1fr]">
        <Card className="flex flex-col items-center justify-center text-center">
          <p className="text-xs uppercase tracking-wide text-muted">Overall score</p>
          <motion.p
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className={cn("mt-2 text-6xl font-semibold", scoreTone(report.overallScore))}
          >
            {Math.round(report.overallScore)}
          </motion.p>
          <p className="text-sm text-muted">out of 100</p>
        </Card>
        <Card>
          <h2 className="mb-2 font-medium">Summary</h2>
          <p className="whitespace-pre-wrap text-sm leading-relaxed">{report.summary}</p>
        </Card>
      </div>

      <Card>
        <h2 className="mb-4 font-medium">Dimensions</h2>
        <ul className="flex flex-col gap-4">
          {DIMENSIONS.map(({ key, label }) => {
            const d = report.dimensions[key];
            if (!d) return null;
            return (
              <li key={key}>
                <div className="mb-1 flex justify-between text-sm">
                  <span className="font-medium">{label}</span>
                  <span className={scoreTone(d.score)}>{Math.round(d.score)}</span>
                </div>
                <div
                  className="h-2 overflow-hidden rounded-full bg-surface-2"
                  role="meter"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={d.score}
                  aria-label={label}
                >
                  <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(0, Math.min(100, d.score))}%` }} />
                </div>
                {d.comment && <p className="mt-1.5 text-sm text-muted">{d.comment}</p>}
                {d.evidence?.length > 0 && (
                  <details className="mt-1.5 text-sm">
                    <summary className="cursor-pointer text-xs text-accent">Evidence from your answers</summary>
                    <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
                      {d.evidence.map((e, i) => (
                        <li key={i}>{e}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      </Card>

      <div className="grid gap-6 md:grid-cols-3">
        <List title="Strengths" items={report.strengths} empty="No specific strengths recorded." />
        <List title="Weaknesses" items={report.weaknesses} empty="No specific weaknesses recorded." />
        <List title="Missing information" items={report.missingInformation} empty="Nothing notable was missing." />
      </div>

      <Card>
        <h2 className="mb-4 font-medium">Feedback by question</h2>
        <ol className="flex flex-col gap-5">
          {report.questionFeedback
            .slice()
            .sort((a, b) => a.questionNumber - b.questionNumber)
            .map((q) => (
              <li key={q.questionMessageId} className="border-b border-line pb-5 last:border-0 last:pb-0">
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 text-xs text-muted">Q{q.questionNumber}</span>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{q.question}</p>
                    <p className="mt-2 text-sm text-muted">
                      <span className="font-medium text-fg">Summary of your answer: </span>
                      {q.answerSummary}
                    </p>
                    {q.answer && (
                      <details className="mt-1 text-sm">
                        <summary className="cursor-pointer text-xs text-accent">Show your full answer</summary>
                        <p className="mt-1 whitespace-pre-wrap rounded-lg bg-surface-2 p-3 text-muted">{q.answer}</p>
                      </details>
                    )}
                    <p className="mt-2 text-sm">{q.feedback}</p>
                    {q.idealAnswerPoints.length > 0 && (
                      <div className="mt-2">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted">A strong answer would cover</p>
                        <ul className="mt-1 list-disc pl-5 text-sm">
                          {q.idealAnswerPoints.map((p, i) => (
                            <li key={i}>{p}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                  <span className={cn("font-semibold", scoreTone(q.score))}>{Math.round(q.score)}</span>
                </div>
              </li>
            ))}
        </ol>
      </Card>

      <Card>
        <h2 className="mb-4 font-medium">Recommendations</h2>
        <ul className="flex flex-col gap-3">
          {report.recommendations.map((r, i) => (
            <li key={i} className="flex gap-3">
              <Badge
                className={cn(
                  "h-fit shrink-0",
                  r.priority === "high" && "border-danger/40 text-danger",
                  r.priority === "medium" && "border-warning/40 text-warning",
                )}
              >
                {r.priority}
              </Badge>
              <div>
                <p className="font-medium">{r.title}</p>
                <p className="text-sm text-muted">{r.detail}</p>
              </div>
            </li>
          ))}
        </ul>
      </Card>
      {report.practiceTopics?.length > 0 && (
        <Card>
          <h2 className="mb-3 font-medium">Recommended practice topics</h2>
          <ul className="flex flex-wrap gap-2">
            {report.practiceTopics.map((t, i) => (
              <li key={i} className="rounded-full border border-line bg-surface-2 px-3 py-1 text-sm">
                {t}
              </li>
            ))}
          </ul>
          <Link href="/interviews/new" className="mt-4 inline-block text-sm text-accent underline">
            Practise again
          </Link>
        </Card>
      )}
      <p className="text-xs text-muted">Generated {formatDate(report.createdAt)}</p>
    </div>
  );
}

function ReportContent({ id }: { id: string }) {
  const qc = useQueryClient();
  const detail = useSessionDetail(id);
  const session = detail.data?.session;
  const evalStatus = session?.evaluationStatus;
  const finished = session?.status === "completed" || session?.status === "ended_early";
  const reportExpected = evalStatus === "completed" || evalStatus === "pending" || evalStatus === "running";

  const report = useQuery({
    queryKey: qk.report(id),
    queryFn: () => api.getReport(id),
    enabled: !!session && finished && reportExpected,
    refetchInterval: (q) => (q.state.data && !q.state.data.ready ? 4000 : false),
  });

  // While evaluation is in flight, keep the session's evaluationStatus fresh too
  // (covers a failure if the socket notification is missed).
  const refetchSession = detail.refetch;
  useEffect(() => {
    if (evalStatus !== "pending" && evalStatus !== "running") return;
    const t = setInterval(() => void refetchSession(), 5000);
    return () => clearInterval(t);
  }, [evalStatus, refetchSession]);

  const onReady = useCallback(() => void qc.invalidateQueries({ queryKey: qk.report(id) }), [qc, id]);
  useSessionSocket(id, { onReportReady: onReady });

  const evaluate = useMutation({
    mutationFn: () => api.evaluate(id),
    onSuccess: (res) => {
      qc.setQueryData(qk.session(id), (prev: typeof detail.data) => (prev ? { ...prev, session: res.session } : prev));
      void qc.invalidateQueries({ queryKey: qk.report(id) });
    },
  });

  if (detail.isPending) {
    return (
      <p className="text-sm text-muted">
        <Spinner className="mr-2" /> Loading…
      </p>
    );
  }
  if (detail.isError || !session) return <Alert>{errorMessage(detail.error, "Could not load this interview.")}</Alert>;

  const header = (
    <PageHeader
      title="Interview result"
      subtitle={`${session.config.title || session.config.subject} · ${typeLabel(session.config.interviewType)} · ${formatDate(session.completedAt ?? session.updatedAt)}`}
      actions={
        <Link href={`/interviews/${id}`} className="text-sm text-accent">
          View transcript
        </Link>
      }
    />
  );

  if (!finished) {
    return (
      <>
        {header}
        <Alert tone="info">
          This interview isn&apos;t finished yet. <Link className="underline" href={`/interviews/${id}`}>Return to the interview</Link>.
        </Alert>
      </>
    );
  }

  if (report.data?.ready) {
    return (
      <>
        {header}
        <ReportView report={report.data.report} />
      </>
    );
  }

  return (
    <>
      {header}
      <Card className="flex flex-col items-start gap-3">
        {evalStatus === "skipped" && (
          <>
            <h2 className="font-medium">No evaluation for this interview</h2>
            <p className="text-sm text-muted">
              This interview ended before it was complete, and evaluating incomplete interviews is turned off.
              Finish a full interview to get a detailed report.
            </p>
            <Link href="/interviews/new" className="text-sm text-accent underline">
              Start a new interview
            </Link>
          </>
        )}
        {(evalStatus === "pending" || evalStatus === "running" || evaluate.isPending) && (
          <p className="flex items-center gap-2 text-sm text-muted" role="status">
            <Spinner /> Generating your evaluation. This can take a minute…
          </p>
        )}
        {(evalStatus === "failed" || evalStatus === "none") && !evaluate.isPending && (
          <>
            <p className="text-sm">
              {evalStatus === "failed"
                ? "The evaluation could not be generated."
                : "This interview has not been evaluated yet."}
            </p>
            <Button onClick={() => evaluate.mutate()}>
              {evalStatus === "failed" ? "Retry evaluation" : "Generate evaluation"}
            </Button>
          </>
        )}
        {evaluate.isError && <Alert>{errorMessage(evaluate.error)}</Alert>}
        {report.isError && <Alert>{errorMessage(report.error)}</Alert>}
        {evalStatus && evalStatus !== "skipped" && (
          <p className="text-xs text-muted">Status: {evaluationLabel[evalStatus]}</p>
        )}
      </Card>
    </>
  );
}

function ReportRoute() {
  const params = useParams<{ id: string }>();
  return (
    <AppShell>
      <ReportContent id={params?.id ?? ""} />
    </AppShell>
  );
}

export default function ReportPage() {
  return (
    <Suspense fallback={<div className="flex flex-1 items-center justify-center p-10 text-sm text-muted" role="status">Loading…</div>}>
      <ReportRoute />
    </Suspense>
  );
}
