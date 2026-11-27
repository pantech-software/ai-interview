"use client";

import { useState } from "react";
import { AppShell } from "@/components/AppShell";
import { SessionRow } from "@/components/SessionRow";
import { Alert, Button, Card, PageHeader, Select, Spinner } from "@/components/ui";
import { useSessions } from "@/hooks/queries";
import { errorMessage } from "@/lib/errors";
import { statusLabel } from "@/lib/format";
import type { SessionStatus } from "@/lib/types";

const LIMIT = 10;

function HistoryContent() {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<SessionStatus | "">("");
  const q = useSessions(page, LIMIT, status || undefined);
  const totalPages = q.data ? Math.max(1, Math.ceil(q.data.total / LIMIT)) : 1;

  return (
    <>
      <PageHeader
        title="Interview history"
        subtitle="All of your past and ongoing interviews."
        actions={
          <div className="flex items-center gap-2">
            <label htmlFor="status" className="text-sm text-muted">
              Status
            </label>
            <Select
              id="status"
              className="w-44"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as SessionStatus | "");
                setPage(1);
              }}
            >
              <option value="">All</option>
              {(Object.keys(statusLabel) as SessionStatus[]).map((s) => (
                <option key={s} value={s}>
                  {statusLabel[s]}
                </option>
              ))}
            </Select>
          </div>
        }
      />
      {q.isPending ? (
        <p className="text-sm text-muted">
          <Spinner className="mr-2" /> Loading…
        </p>
      ) : q.isError ? (
        <Alert>{errorMessage(q.error)}</Alert>
      ) : q.data.items.length === 0 ? (
        <Card>
          <p className="text-sm text-muted">No interviews found.</p>
        </Card>
      ) : (
        <>
          <ul className="flex flex-col gap-2">
            {q.data.items.map((s) => (
              <SessionRow key={s.id} session={s} />
            ))}
          </ul>
          <nav aria-label="Pagination" className="mt-6 flex items-center justify-between text-sm">
            <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </Button>
            <span className="text-muted">
              Page {page} of {totalPages} · {q.data.total} total
            </span>
            <Button
              variant="secondary"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </nav>
        </>
      )}
    </>
  );
}

export default function HistoryPage() {
  return (
    <AppShell>
      <HistoryContent />
    </AppShell>
  );
}
