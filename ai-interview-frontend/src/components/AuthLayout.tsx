"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { useAuthStore } from "@/stores/auth";

export function nextPath(): string {
  if (typeof window === "undefined") return "/dashboard";
  const n = new URLSearchParams(window.location.search).get("next");
  // Only allow same-site relative paths.
  return n && n.startsWith("/") && !n.startsWith("//") ? n : "/dashboard";
}

export function AuthLayout({
  title,
  subtitle,
  children,
  redirectIfAuthed = true,
}: {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  redirectIfAuthed?: boolean;
}) {
  const status = useAuthStore((s) => s.status);
  const isGuest = useAuthStore((s) => s.user?.isGuest);
  const router = useRouter();

  useEffect(() => {
    if (redirectIfAuthed && status === "authenticated" && !isGuest) router.replace(nextPath());
  }, [status, isGuest, router, redirectIfAuthed]);

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 py-12">
      <Link href="/" className="mb-8 font-semibold tracking-tight">
        Interview Studio
      </Link>
      <div className="w-full max-w-sm rounded-xl border border-line bg-surface p-6 shadow-sm">
        <h1 className="text-xl font-semibold">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
        <div className="mt-6">{children}</div>
      </div>
    </div>
  );
}
