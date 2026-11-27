"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AuthLayout } from "@/components/AuthLayout";
import { Alert, Button } from "@/components/ui";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useAuthStore } from "@/stores/auth";

const POINTS = [
  "Every interview type, voice or text, with a full evaluation report.",
  "No email or password. Your progress lives in this browser session.",
  "Create an account at any time to keep your guest interviews and reports.",
];

export default function GuestPage() {
  const router = useRouter();
  const status = useAuthStore((s) => s.status);
  const isGuest = useAuthStore((s) => s.user?.isGuest);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setError(null);
    setLoading(true);
    try {
      const res = await api.guest();
      useAuthStore.getState().setAuth(res);
      router.replace("/dashboard");
    } catch (err) {
      setError(errorMessage(err, "Could not start a guest session."));
    } finally {
      setLoading(false);
    }
  }

  const alreadyGuest = status === "authenticated" && isGuest;

  return (
    <AuthLayout title="Continue as a guest" subtitle="Practise right away without creating an account.">
      <ul className="mb-6 flex flex-col gap-2 text-sm">
        {POINTS.map((p) => (
          <li key={p} className="flex gap-2">
            <span aria-hidden className="text-accent">✓</span>
            <span>{p}</span>
          </li>
        ))}
      </ul>
      {error && (
        <div className="mb-4">
          <Alert>{error}</Alert>
        </div>
      )}
      {alreadyGuest ? (
        <Button className="w-full" onClick={() => router.replace("/dashboard")}>
          Go to your dashboard
        </Button>
      ) : (
        <Button className="w-full" onClick={start} loading={loading}>
          Start as guest
        </Button>
      )}
      <p className="mt-6 text-center text-sm text-muted">
        Prefer an account?{" "}
        <Link className="text-accent underline" href="/register">
          Register
        </Link>{" "}
        or{" "}
        <Link className="text-accent underline" href="/login">
          sign in
        </Link>
        .
      </p>
    </AuthLayout>
  );
}
