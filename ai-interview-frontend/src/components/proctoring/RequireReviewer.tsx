"use client";

import type { ReactNode } from "react";
import { Alert } from "@/components/ui";
import { useAuthStore } from "@/stores/auth";

/** UX guard only: the API independently enforces reviewer/admin roles on every request. */
export function RequireReviewer({ children, admin }: { children: ReactNode; admin?: boolean }) {
  const role = useAuthStore((s) => s.user?.role);
  const allowed = admin ? role === "admin" : role === "reviewer" || role === "admin";
  if (!allowed) {
    return <Alert>You do not have access to proctoring reviews. Ask an administrator for the reviewer role.</Alert>;
  }
  return <>{children}</>;
}

export function formatDateTime(v: string | number | null | undefined) {
  if (v == null) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString([], { dateStyle: "medium", timeStyle: "medium" });
}

export function formatOffset(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h ? `${h}:` : ""}${String(m).padStart(h ? 2 : 1, "0")}:${String(sec).padStart(2, "0")}`;
}
