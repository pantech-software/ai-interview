"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { AuthLayout, nextPath } from "@/components/AuthLayout";
import { Alert, Button, Field, Input } from "@/components/ui";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/apiClient";
import { fieldErrors } from "@/lib/errors";
import { useAuthStore } from "@/stores/auth";

export default function RegisterPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [guestLoading, setGuestLoading] = useState(false);
  // A guest who registers is upgraded in place (the guest bearer token is sent), keeping their interviews.
  const isGuest = useAuthStore((s) => s.status === "authenticated" && !!s.user?.isGuest);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFields({});
    if (password.length < 8) {
      setFields({ password: "Use at least 8 characters." });
      return;
    }
    setLoading(true);
    try {
      const res = await api.register({ name: name.trim(), email: email.trim(), password });
      useAuthStore.getState().setAuth(res);
      router.replace(nextPath());
    } catch (err) {
      setFields(fieldErrors(err));
      setError(err instanceof ApiError ? err.message : "Registration failed.");
    } finally {
      setLoading(false);
    }
  }

  async function continueAsGuest() {
    setError(null);
    setGuestLoading(true);
    try {
      const res = await api.guest();
      useAuthStore.getState().setAuth(res);
      router.replace("/dashboard");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start a guest session.");
    } finally {
      setGuestLoading(false);
    }
  }

  return (
    <AuthLayout
      title={isGuest ? "Save your guest progress" : "Create your account"}
      subtitle={
        <>
          Already registered?{" "}
          <Link className="text-accent underline" href="/login">
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        {error && <Alert>{error}</Alert>}
        <Field label="Name" htmlFor="name" error={fields.name}>
          <Input id="name" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Email" htmlFor="email" error={fields.email}>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field label="Password" htmlFor="password" hint="At least 8 characters." error={fields.password}>
          <Input
            id="password"
            type="password"
            autoComplete="new-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Button type="submit" loading={loading} disabled={!name || !email || !password}>
          Create account
        </Button>
      </form>
      {!isGuest && (
      <div id="guest" className="mt-6 border-t border-line pt-6">
        <p className="mb-3 text-sm text-muted">
          Want to try it first? A guest account works fully, and you can create an account later. <Link href="/guest" className="underline">Learn about guest mode</Link>.
        </p>
        <Button variant="secondary" className="w-full" onClick={continueAsGuest} loading={guestLoading}>
          Continue as guest
        </Button>
      </div>
      )}
    </AuthLayout>
  );
}
