"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { disconnectSocket } from "@/lib/socket";
import { useAuthStore } from "@/stores/auth";
import { Button, Spinner, cn } from "./ui";

const NAV = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/interviews/new", label: "New interview" },
  { href: "/history", label: "History" },
  { href: "/profile", label: "Profile" },
  { href: "/settings", label: "Settings" },
];
/** Shown only to reviewer/admin accounts; the API enforces the same roles. */
const REVIEW_NAV = [{ href: "/review", label: "Proctoring review" }];

export function useLogout() {
  const router = useRouter();
  const qc = useQueryClient();
  return async () => {
    try {
      await api.logout();
    } catch {
      /* best effort */
    }
    disconnectSocket();
    useAuthStore.getState().clear();
    qc.clear();
    router.replace("/login");
  };
}

/** Authenticated layout: redirects anonymous visitors to /login. */
export function AppShell({ children, wide, bare }: { children: ReactNode; wide?: boolean; bare?: boolean }) {
  const status = useAuthStore((s) => s.status);
  const user = useAuthStore((s) => s.user);
  const router = useRouter();
  const pathname = usePathname();
  const logout = useLogout();

  useEffect(() => {
    if (status === "anonymous") {
      router.replace(`/login?next=${encodeURIComponent(pathname)}`);
    }
  }, [status, router, pathname]);

  if (status !== "authenticated") {
    return (
      <div className="flex flex-1 items-center justify-center p-10 text-muted" role="status">
        <Spinner className="mr-2" /> Loading…
      </div>
    );
  }

  if (bare) {
    // Distraction-free layout for the live interview room.
    return (
      <div className="flex flex-1 flex-col">
        <header className="border-b border-line bg-surface/80 backdrop-blur">
          <div className="mx-auto flex max-w-7xl items-center gap-4 px-4 py-2.5">
            <Link href="/dashboard" className="text-sm font-semibold tracking-tight">
              Interview Studio
            </Link>
            <Link href="/dashboard" className="ml-auto text-xs text-muted hover:text-fg">
              Dashboard
            </Link>
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-3 py-4 sm:px-4 sm:py-6">{children}</main>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col">
      <header className="sticky top-0 z-20 border-b border-line bg-surface/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <Link href="/dashboard" className="font-semibold tracking-tight">
            Interview Studio
          </Link>
          <nav aria-label="Main" className="flex flex-wrap gap-1">
            {[...NAV, ...(user?.role === "reviewer" || user?.role === "admin" ? REVIEW_NAV : [])].map((n) => {
              const active = pathname === n.href || pathname.startsWith(`${n.href}/`);
              return (
                <Link
                  key={n.href}
                  href={n.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-sm",
                    active ? "bg-accent-soft text-accent" : "text-muted hover:text-fg",
                  )}
                >
                  {n.label}
                </Link>
              );
            })}
          </nav>
          <div className="ml-auto flex items-center gap-3 text-sm">
            <span className="text-muted">
              {user?.name}
              {user?.isGuest && " (guest)"}
            </span>
            <Button variant="ghost" onClick={logout}>
              Sign out
            </Button>
          </div>
        </div>
      </header>
      {user?.isGuest && (
        <div className="border-b border-line bg-accent-soft px-4 py-2 text-center text-xs text-accent">
          You are using a guest account. <Link href="/register" className="underline">Create an account</Link> to keep your history.
        </div>
      )}
      <main className={cn("mx-auto w-full flex-1 px-4 py-8", wide ? "max-w-6xl" : "max-w-5xl")}>
        {children}
      </main>
    </div>
  );
}
