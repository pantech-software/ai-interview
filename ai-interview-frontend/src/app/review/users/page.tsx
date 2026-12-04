"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { RequireReviewer } from "@/components/proctoring/RequireReviewer";
import { Alert, Card, Input, PageHeader, Select, Spinner } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { reviewApi } from "@/lib/proctoring/api";
import type { User } from "@/lib/types";
import { useAuthStore } from "@/stores/auth";

function Roles() {
  const [q, setQ] = useState("");
  const me = useAuthStore((s) => s.user?.id);
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ["admin-users", q], queryFn: () => reviewApi.users(q) });
  const setRole = useMutation({
    mutationFn: ({ id, role }: { id: string; role: User["role"] }) => reviewApi.setRole(id, role),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["admin-users"] }),
  });
  return (
    <>
      <Link href="/review" className="text-sm text-accent hover:underline">← Proctoring review</Link>
      <PageHeader title="Reviewer roles" subtitle="Reviewers (HR) can watch recordings and review alerts of all candidates. Admins can also delete recordings and manage roles." />
      <Card className="flex flex-col gap-3">
        <Input placeholder="Search registered users by name or email…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search users" />
        {users.isError && <Alert>{errorMessage(users.error)}</Alert>}
        {setRole.isError && <Alert>{errorMessage(setRole.error)}</Alert>}
        {users.isPending ? (
          <p className="text-sm text-muted"><Spinner className="mr-2" /> Loading…</p>
        ) : (
          <ul className="divide-y divide-line">
            {users.data?.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="mr-auto">
                  {u.name} <span className="text-muted">{u.email}</span>
                </span>
                <Select
                  aria-label={`Role of ${u.name}`}
                  className="w-auto py-1 text-sm"
                  value={u.role}
                  disabled={u.id === me || setRole.isPending}
                  onChange={(e) => setRole.mutate({ id: u.id, role: e.target.value as User["role"] })}
                >
                  <option value="candidate">Candidate</option>
                  <option value="reviewer">Reviewer (HR)</option>
                  <option value="admin">Admin</option>
                </Select>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

export default function ReviewUsersPage() {
  return (
    <AppShell>
      <RequireReviewer admin>
        <Roles />
      </RequireReviewer>
    </AppShell>
  );
}
