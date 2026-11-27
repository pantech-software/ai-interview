"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { useAuthStore } from "@/stores/auth";

const FEATURES = [
  {
    title: "Adaptive questioning",
    body: "The interviewer reads your actual answer, then follows up on gaps or moves on, one clear question at a time.",
  },
  {
    title: "Your interview, your rules",
    body: "Pick the category, subject, target university or company, difficulty, language and duration. Add background so questions fit you.",
  },
  {
    title: "Voice or text",
    body: "Answer by speaking or typing. The interviewer can read each question aloud, and you can interrupt at any time.",
  },
  {
    title: "Detailed evaluation",
    body: "Get an overall score, five scored dimensions, feedback on each question, and concrete next steps.",
  },
];

export default function LandingPage() {
  const status = useAuthStore((s) => s.status);
  const authed = status === "authenticated";

  return (
    <div className="flex flex-1 flex-col">
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between px-4 py-5">
        <span className="font-semibold tracking-tight">Interview Studio</span>
        <nav className="flex items-center gap-2 text-sm">
          {authed ? (
            <Link href="/dashboard" className="rounded-lg bg-accent px-4 py-2 font-medium text-accent-fg">
              Open dashboard
            </Link>
          ) : (
            <>
              <Link href="/guest" className="hidden rounded-lg px-3 py-2 text-muted hover:text-fg sm:inline">
                Guest access
              </Link>
              <Link href="/login" className="rounded-lg px-3 py-2 text-muted hover:text-fg">
                Sign in
              </Link>
              <Link href="/register" className="rounded-lg bg-accent px-4 py-2 font-medium text-accent-fg">
                Get started
              </Link>
            </>
          )}
        </nav>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4">
        <motion.section
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35 }}
          className="py-20 text-center sm:py-28"
        >
          <h1 className="mx-auto max-w-3xl text-4xl font-semibold tracking-tight sm:text-5xl">
            Practise interviews with an AI that listens to you
          </h1>
          <p className="mx-auto mt-5 max-w-2xl text-lg text-muted">
            Practise university admission, job, technical, visa and general interviews in English, Bengali
            or Hindi. Each follow-up depends on what you actually said. No application or portal account needed.
          </p>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <Link
              href={authed ? "/interviews/new" : "/register"}
              className="rounded-lg bg-accent px-5 py-2.5 font-medium text-accent-fg"
            >
              {authed ? "Start an interview" : "Create a free account"}
            </Link>
            {!authed && (
              <Link
                href="/guest"
                className="rounded-lg border border-line bg-surface px-5 py-2.5 font-medium"
              >
                Try as guest
              </Link>
            )}
          </div>
        </motion.section>

        <section className="grid gap-4 pb-20 sm:grid-cols-2 lg:grid-cols-4">
          {FEATURES.map((f) => (
            <div key={f.title} className="rounded-xl border border-line bg-surface p-5">
              <h2 className="font-medium">{f.title}</h2>
              <p className="mt-2 text-sm text-muted">{f.body}</p>
            </div>
          ))}
        </section>

        <section className="pb-24">
          <h2 className="mb-6 text-center text-xl font-semibold">How it works</h2>
          <ol className="mx-auto grid max-w-4xl gap-3 sm:grid-cols-5">
            {["Sign in or continue as guest", "Configure your interview", "Answer questions", "AI evaluation", "Review your report"].map(
              (s, i) => (
                <li key={s} className="rounded-lg border border-line bg-surface p-3 text-center text-sm">
                  <span className="block text-xs text-muted">Step {i + 1}</span>
                  {s}
                </li>
              ),
            )}
          </ol>
        </section>
      </main>
      <footer className="border-t border-line py-6 text-center text-xs text-muted">
        Interview Studio is an independent practice platform.
      </footer>
    </div>
  );
}
