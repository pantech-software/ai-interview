"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { AppShell, useLogout } from "@/components/AppShell";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Alert, Badge, Button, Card, Field, Input, PageHeader } from "@/components/ui";
import { useStats, useUsage } from "@/hooks/queries";
import { api } from "@/lib/api";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { formatDate, scoreTone, typeLabel } from "@/lib/format";
import type { User } from "@/lib/types";
import { useAuthStore } from "@/stores/auth";

function AccountCard({ user }: { user: User }) {
  const [name, setName] = useState(user.name);
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: () => api.updateMe({ name: name.trim() }),
    onSuccess: ({ user }) => {
      useAuthStore.getState().setUser(user);
      setSaved(true);
    },
  });
  function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSaved(false);
    save.mutate();
  }
  return (
    <Card>
      <div className="mb-4 flex items-center gap-2">
        <h2 className="mr-auto font-medium">Account</h2>
        <Badge>{user.isGuest ? "Guest account" : "Registered account"}</Badge>
      </div>
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
        {saved && <Alert tone="success">Saved.</Alert>}
        <Field label="Name" htmlFor="name" error={fieldErrors(save.error).name}>
          <Input id="name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Email" htmlFor="email" hint={user.isGuest ? "Guest accounts have no email." : undefined}>
          <Input id="email" value={user.email ?? "—"} disabled />
        </Field>
        <p className="text-xs text-muted">Member since {formatDate(user.createdAt)}</p>
        <div>
          <Button type="submit" loading={save.isPending} disabled={!name.trim() || name.trim() === user.name}>
            Save name
          </Button>
        </div>
      </form>
    </Card>
  );
}

function StatsCard() {
  const stats = useStats();
  const usage = useUsage();
  const s = stats.data;
  const items: [string, string, string?][] = s
    ? [
        ["Interviews", String(s.totalInterviews)],
        ["Completed", String(s.completed)],
        ["Evaluated", String(s.evaluated)],
        ["Average score", s.averageScore != null ? String(Math.round(s.averageScore)) : "—", scoreTone(s.averageScore)],
        ["Best score", s.bestScore != null ? String(Math.round(s.bestScore)) : "—", scoreTone(s.bestScore)],
      ]
    : [];
  return (
    <Card>
      <h2 className="mb-4 font-medium">Practice summary</h2>
      {stats.isError && <Alert>{errorMessage(stats.error, "Could not load statistics.")}</Alert>}
      {s && (
        <>
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-5">
            {items.map(([label, value, tone]) => (
              <div key={label}>
                <dt className="text-xs uppercase tracking-wide text-muted">{label}</dt>
                <dd className={`mt-1 text-2xl font-semibold ${tone ?? ""}`}>{value}</dd>
              </div>
            ))}
          </dl>
          {s.byType.length > 0 && (
            <ul className="mt-5 grid gap-2 border-t border-line pt-4 text-sm sm:grid-cols-2">
              {s.byType.map((t) => (
                <li key={t.interviewType} className="flex justify-between">
                  <span>{typeLabel(t.interviewType)}</span>
                  <span className="text-muted">
                    {t.count} · avg{" "}
                    <span className={scoreTone(t.averageScore)}>{t.averageScore != null ? Math.round(t.averageScore) : "—"}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {usage.data && (
        <p className="mt-4 text-xs text-muted">
          AI usage: {usage.data.totals.calls} calls · {usage.data.totals.totalTokens.toLocaleString()} tokens ·{" "}
          {usage.data.totals.ttsCharacters.toLocaleString()} characters spoken
        </p>
      )}
    </Card>
  );
}

function PasswordForm() {
  const [currentPassword, setCurrent] = useState("");
  const [newPassword, setNew] = useState("");
  const [done, setDone] = useState(false);
  const change = useMutation({
    mutationFn: () => api.changePassword({ currentPassword, newPassword }),
    onSuccess: () => {
      setDone(true);
      setCurrent("");
      setNew("");
    },
  });
  return (
    <Card>
      <h2 className="mb-4 font-medium">Change password</h2>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setDone(false);
          change.mutate();
        }}
      >
        {change.isError && <Alert>{errorMessage(change.error)}</Alert>}
        {done && <Alert tone="success">Password updated.</Alert>}
        <Field label="Current password" htmlFor="cur-pw">
          <Input id="cur-pw" type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} />
        </Field>
        <Field label="New password" htmlFor="new-pw" hint="At least 8 characters.">
          <Input id="new-pw" type="password" autoComplete="new-password" value={newPassword} onChange={(e) => setNew(e.target.value)} />
        </Field>
        <div>
          <Button type="submit" loading={change.isPending} disabled={!currentPassword || newPassword.length < 8}>
            Update password
          </Button>
        </div>
      </form>
    </Card>
  );
}

function DangerZone() {
  const [open, setOpen] = useState(false);
  const logout = useLogout();
  const del = useMutation({ mutationFn: () => api.deleteMe(), onSuccess: () => void logout() });
  return (
    <Card className="border-danger/40">
      <h2 className="mb-1 font-medium text-danger">Delete account</h2>
      <p className="mb-4 text-sm text-muted">
        Permanently deletes your account, interviews, transcripts and reports. This can&apos;t be undone.
      </p>
      {del.isError && (
        <div className="mb-3">
          <Alert>{errorMessage(del.error)}</Alert>
        </div>
      )}
      <Button variant="danger" onClick={() => setOpen(true)}>
        Delete my account
      </Button>
      <ConfirmDialog
        open={open}
        title="Delete your account?"
        body="All of your interviews and reports will be permanently removed."
        confirmLabel="Delete permanently"
        danger
        loading={del.isPending}
        onConfirm={() => del.mutate()}
        onCancel={() => setOpen(false)}
      />
    </Card>
  );
}

function ProfileContent() {
  const user = useAuthStore((s) => s.user);
  if (!user) return null;
  return (
    <>
      <PageHeader title="Profile" subtitle="Your account and practice history at a glance." />
      <div className="flex flex-col gap-6">
        {user.isGuest && (
          <Alert tone="info">
            You are using a guest account.{" "}
            <Link href="/register" className="underline">
              Create an account
            </Link>{" "}
            to keep your interviews and reports.
          </Alert>
        )}
        <AccountCard key={user.id + user.name} user={user} />
        <StatsCard />
        {!user.isGuest && <PasswordForm />}
        <DangerZone />
      </div>
    </>
  );
}

export default function ProfilePage() {
  return (
    <AppShell>
      <ProfileContent />
    </AppShell>
  );
}
