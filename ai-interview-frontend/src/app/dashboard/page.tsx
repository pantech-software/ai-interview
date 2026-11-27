"use client";

import Link from "next/link";
import { AppShell } from "@/components/AppShell";
import { SessionRow } from "@/components/SessionRow";
import { Alert, Card, PageHeader, Spinner } from "@/components/ui";
import { useSessions, useStats } from "@/hooks/queries";
import { errorMessage } from "@/lib/errors";
import { scoreTone, typeLabel } from "@/lib/format";
import { useAuthStore } from "@/stores/auth";

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <Card>
      <p className="text-xs uppercase tracking-wide text-muted">{label}</p>
      <p className={`mt-2 text-3xl font-semibold ${tone ?? ""}`}>{value}</p>
    </Card>
  );
}

function DashboardContent() {
  const user = useAuthStore((s) => s.user);
  const stats = useStats();
  const recent = useSessions(1, 5);

  const s = stats.data;
  const inProgress = recent.data?.items.find((x) => x.status === "in_progress" || x.status === "created");

  return (
    <>
      <PageHeader
        title={`Welcome${user?.name ? `, ${user.name}` : ""}`}
        subtitle="Set up a new interview or pick up where you left off."
        actions={
          <Link href="/interviews/new" className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg">
            New interview
          </Link>
        }
      />

      {inProgress && (
        <div className="mb-6">
          <Alert tone="info">
            You have an unfinished interview: <strong>{inProgress.config.subject}</strong>.{" "}
            <Link className="underline" href={`/interviews/${inProgress.id}`}>
              Resume
            </Link>
          </Alert>
        </div>
      )}

      {stats.isError && <Alert>{errorMessage(stats.error, "Could not load statistics.")}</Alert>}
      <div className="grid gap-4 sm:grid-cols-3">
        <Stat label="Interviews" value={s ? String(s.totalInterviews) : "—"} />
        <Stat label="Completed" value={s ? String(s.completed) : "—"} />
        <Stat
          label="Average score"
          value={s?.averageScore != null ? String(Math.round(s.averageScore)) : "—"}
          tone={scoreTone(s?.averageScore)}
        />
      </div>

      {s?.byType && s.byType.length > 0 && (
        <Card className="mt-6">
          <h2 className="mb-3 font-medium">By interview type</h2>
          <ul className="grid gap-2 sm:grid-cols-2">
            {s.byType.map((t) => (
              <li key={t.interviewType} className="flex justify-between text-sm">
                <span>{typeLabel(t.interviewType)}</span>
                <span className="text-muted">
                  {t.count} · avg{" "}
                  <span className={scoreTone(t.averageScore)}>
                    {t.averageScore != null ? Math.round(t.averageScore) : "—"}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <section className="mt-8">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-medium">Recent interviews</h2>
          <Link href="/history" className="text-sm text-accent">
            View all
          </Link>
        </div>
        {recent.isPending ? (
          <p className="text-sm text-muted">
            <Spinner className="mr-2" /> Loading…
          </p>
        ) : recent.isError ? (
          <Alert>{errorMessage(recent.error)}</Alert>
        ) : recent.data.items.length === 0 ? (
          <Card>
            <p className="text-sm text-muted">
              No interviews yet. <Link href="/interviews/new" className="text-accent underline">Set up your first one</Link>.
            </p>
          </Card>
        ) : (
          <ul className="flex flex-col gap-2">
            {recent.data.items.map((x) => (
              <SessionRow key={x.id} session={x} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export default function DashboardPage() {
  return (
    <AppShell>
      <DashboardContent />
    </AppShell>
  );
}
