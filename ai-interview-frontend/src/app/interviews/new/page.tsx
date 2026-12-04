"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { AppShell } from "@/components/AppShell";
import { Alert, Button, Card, Field, Input, PageHeader, Select, Spinner, Textarea, cn } from "@/components/ui";
import { qk, useInterviewOptions, useInterviewQuota, useVoiceStatus } from "@/hooks/queries";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/apiClient";
import { summarizeQuota } from "@/lib/quota";
import { errorMessage, fieldErrors } from "@/lib/errors";
import { humanize, typeLabel } from "@/lib/format";
import { LIMITS, buildConfigInput, defaultQuestionsFor, initialSetupForm, validateSetup, type SetupForm } from "@/lib/setup";
import type { InterviewOptions } from "@/lib/types";
import { useAuthStore } from "@/stores/auth";
import { newIdempotencyKey } from "@/stores/interview";
import { proctoringApi } from "@/lib/proctoring/api";

function Segmented<V extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: V;
  options: { value: V; label: string }[];
  onChange: (v: V) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex rounded-lg border border-line bg-surface-2 p-0.5">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "flex-1 rounded-md px-3 py-1.5 text-sm transition",
            value === o.value ? "bg-surface font-medium text-fg shadow-sm" : "text-muted hover:text-fg",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * One Idempotency-Key per creation attempt: reused when the same attempt is retried (double click,
 * network error after the server already created it), so a retry never consumes a second slot.
 * Reset after success or when the request changes.
 */
function useAttemptKey() {
  const ref = useRef<string | null>(null);
  return {
    get: () => (ref.current ??= newIdempotencyKey()),
    reset: () => {
      ref.current = null;
    },
  };
}

/** After any create attempt, refresh the allowance (success consumes a slot; 429 means 0 left). */
function useRefreshQuota() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: qk.quota });
}

const isQuotaError = (err: unknown) => err instanceof ApiError && err.code === "QUOTA_EXCEEDED";

function QuotaBanner() {
  const quota = useInterviewQuota();
  const isGuest = useAuthStore((s) => !!s.user?.isGuest);
  if (!quota.data) return null;
  const q = summarizeQuota(quota.data);
  return (
    <div className="mb-6" data-testid="interview-quota">
      <Alert tone={q.tone}>
        <span className="font-medium">{q.title}.</span> {q.detail}
        {q.exhausted && isGuest && (
          <>
            {" "}
            <Link href="/register" className="underline">
              Create an account
            </Link>
          </>
        )}
      </Alert>
    </div>
  );
}

function SetupFormView({ options }: { options: InterviewOptions }) {
  const router = useRouter();
  const prefs = useAuthStore((s) => s.user?.preferences);
  const [form, setForm] = useState<SetupForm>(() => initialSetupForm(options, prefs));
  const [touched, setTouched] = useState(false);
  const attempt = useAttemptKey();
  const savedSetupId = useRef<string | null>(null);
  const refreshQuota = useRefreshQuota();
  const quota = useInterviewQuota();
  const voice = useVoiceStatus();
  const set = <K extends keyof SetupForm>(k: K, v: SetupForm[K]) => {
    attempt.reset();
    savedSetupId.current = null;
    setForm((f) => ({ ...f, [k]: v }));
  };

  const create = useMutation({
    mutationFn: async (save: boolean) => {
      const config = buildConfigInput(form);
      const key = attempt.get();
      if (save) {
        // Do not save a second copy of the setup when retrying the same attempt.
        savedSetupId.current ??= (await api.createSetup(config)).config.id;
        return api.createSession({ configId: savedSetupId.current }, key);
      }
      return api.createSession({ config }, key);
    },
    onSuccess: ({ session }) => {
      attempt.reset();
      savedSetupId.current = null;
      router.push(`/interviews/${session.id}`);
    },
    onSettled: () => void refreshQuota(),
  });
  const limitReached = quota.data ? quota.data.remaining <= 0 : false;
  const ttsUnavailable = voice.data ? !voice.data.tts.available : false;
  const proctoringConfig = useQuery({ queryKey: ["proctoring-config"], queryFn: proctoringApi.config, staleTime: 10 * 60_000 });
  const proctoringMode = proctoringConfig.data?.mode ?? "off";

  const clientErrors = validateSetup(form, options);
  const serverErrors = fieldErrors(create.error);
  const errs = { ...(touched ? clientErrors : {}), ...serverErrors };
  const type = options.types.find((t) => t.value === form.interviewType) ?? options.types[0]!;
  const defaultQs = defaultQuestionsFor(options, form.durationMinutes);
  const [saveSetup, setSaveSetup] = useState(false);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (Object.keys(clientErrors).length) return;
    create.mutate(saveSetup);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-6 lg:grid-cols-[1fr_340px]">
      <div className="flex flex-col gap-6">
        <Card>
          <h2 className="mb-3 text-sm font-medium">Interview category</h2>
          <div role="radiogroup" aria-label="Interview category" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {options.types.map((t) => {
              const active = t.value === form.interviewType;
              return (
                <motion.button
                  key={t.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  whileTap={{ scale: 0.98 }}
                  onClick={() => set("interviewType", t.value)}
                  className={cn(
                    "rounded-xl border p-3 text-left transition",
                    active ? "border-accent bg-accent-soft" : "border-line bg-surface hover:bg-surface-2",
                  )}
                >
                  <span className={cn("block text-sm font-medium", active && "text-accent")}>{t.label}</span>
                  <span className="mt-1 block text-xs text-muted">{t.description}</span>
                </motion.button>
              );
            })}
          </div>
          {errs.interviewType && <p className="mt-2 text-xs text-danger">{errs.interviewType}</p>}
        </Card>

        <Card className="flex flex-col gap-5">
          {create.isError && !isQuotaError(create.error) && (
            <Alert>{errorMessage(create.error, "Could not create the interview.")}</Alert>
          )}
          <Field label={type.subjectLabel} htmlFor="subject" error={errs.subject}>
            <Input
              id="subject"
              required
              maxLength={LIMITS.subject}
              placeholder={type.subjectPlaceholder}
              value={form.subject}
              onChange={(e) => set("subject", e.target.value)}
            />
          </Field>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label={`${type.organizationLabel} (optional)`} htmlFor="targetOrganization" error={errs.targetOrganization}>
              <Input
                id="targetOrganization"
                maxLength={LIMITS.organization}
                value={form.targetOrganization}
                onChange={(e) => set("targetOrganization", e.target.value)}
              />
            </Field>
            <Field label={`${type.roleLabel} (optional)`} htmlFor="role" error={errs.role}>
              <Input id="role" maxLength={LIMITS.role} value={form.role} onChange={(e) => set("role", e.target.value)} />
            </Field>
          </div>
          <Field
            label="Your background (optional)"
            htmlFor="background"
            hint="Education, experience or goals. The interviewer uses it to tailor questions and never invents details about you."
            error={errs.background}
          >
            <Textarea
              id="background"
              rows={5}
              maxLength={LIMITS.background}
              value={form.background}
              onChange={(e) => set("background", e.target.value)}
            />
          </Field>
        </Card>
      </div>

      <Card className="flex h-fit flex-col gap-5 lg:sticky lg:top-20">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Difficulty</span>
          <Segmented label="Difficulty" value={form.difficulty} options={options.difficulties} onChange={(v) => set("difficulty", v)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Mode</span>
          <Segmented label="Interview mode" value={form.mode} options={options.modes} onChange={(v) => set("mode", v)} />
          <p className="text-xs text-muted">
            {form.mode === "voice"
              ? "The interviewer speaks its questions and you can answer by voice. Typing stays available."
              : "Read and type. You can switch to voice during the interview."}
          </p>
          {form.mode === "voice" && ttsUnavailable && (
            <p className="text-xs text-warning" role="status" data-testid="voice-unavailable-hint">
              Interviewer voice is currently unavailable{voice.data?.tts.reason ? `: ${voice.data.tts.reason}` : "."} You can
              still create this interview: questions will appear as text and you can answer by typing or microphone.{" "}
              <button type="button" className="underline" onClick={() => set("mode", "text")}>
                Use Text mode
              </button>
            </p>
          )}
        </div>
        {proctoringMode !== "off" && (
          <div className="flex flex-col gap-1.5" data-testid="proctoring-option">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={proctoringMode === "required" || form.proctored}
                disabled={proctoringMode === "required"}
                onChange={(e) => set("proctored", e.target.checked)}
              />
              Proctored interview (webcam monitoring and recording)
            </label>
            <p className="text-xs text-muted">
              {proctoringMode === "required"
                ? "All interviews are proctored. "
                : ""}
              Before the interview starts you will be asked to consent. Your camera and microphone are recorded, and
              your browser checks the video on-device for a missing face, other people, or a phone or screen in view.
              Alerts are reviewed by a person.
            </p>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Duration</span>
          <Segmented
            label="Duration"
            value={form.durationMinutes}
            options={options.durations.map((d) => ({ value: d, label: `${d} min` }))}
            onChange={(v) => set("durationMinutes", v)}
          />
        </div>
        <Field label="Language" htmlFor="language" error={errs.language}>
          <Select id="language" value={form.language} onChange={(e) => set("language", e.target.value as SetupForm["language"])}>
            {options.languages.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Question limit (optional)"
          htmlFor="maxQuestions"
          hint={`Default ${defaultQs ?? "—"} for ${form.durationMinutes} minutes. Follow-up questions count toward the limit.`}
          error={errs.maxQuestions}
        >
          <Input
            id="maxQuestions"
            type="number"
            inputMode="numeric"
            min={options.questionLimit.min}
            max={options.questionLimit.max}
            placeholder={defaultQs ? String(defaultQs) : undefined}
            value={form.maxQuestions}
            onChange={(e) => set("maxQuestions", e.target.value)}
          />
        </Field>
        <Field label="Title (optional)" htmlFor="title" error={errs.title}>
          <Input id="title" maxLength={LIMITS.title} value={form.title} onChange={(e) => set("title", e.target.value)} />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={saveSetup} onChange={(e) => setSaveSetup(e.target.checked)} />
          Save this setup for later
        </label>
        {create.isError && isQuotaError(create.error) && <Alert>{errorMessage(create.error)}</Alert>}
        <Button type="submit" loading={create.isPending} disabled={limitReached}>
          {limitReached ? "Daily limit reached" : "Create interview"}
        </Button>
      </Card>
    </form>
  );
}

function SavedSetups() {
  const router = useRouter();
  const qc = useQueryClient();
  const attempt = useAttemptKey();
  const refreshQuota = useRefreshQuota();
  const quota = useInterviewQuota();
  const limitReached = quota.data ? quota.data.remaining <= 0 : false;
  const setups = useQuery({ queryKey: ["setups"], queryFn: () => api.listSetups().then((r) => r.configs) });
  const startFrom = useMutation({
    mutationFn: (configId: string) => api.createSession({ configId }, attempt.get()),
    onSuccess: ({ session }) => {
      attempt.reset();
      router.push(`/interviews/${session.id}`);
    },
    onSettled: () => void refreshQuota(),
  });
  const startSetup = (configId: string) => {
    if (startFrom.variables !== configId) attempt.reset();
    startFrom.mutate(configId);
  };
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteSetup(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["setups"] }),
  });
  if (!setups.data?.length) return null;
  return (
    <Card className="mb-6">
      <h2 className="mb-3 text-sm font-medium">Saved setups</h2>
      {(startFrom.isError || remove.isError) && (
        <div className="mb-3">
          <Alert>{errorMessage(startFrom.error ?? remove.error)}</Alert>
        </div>
      )}
      <ul className="flex flex-col gap-2">
        {setups.data.slice(0, 5).map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
            <div className="mr-auto min-w-0">
              <p className="truncate text-sm font-medium">{c.title || c.subject}</p>
              <p className="text-xs text-muted">
                {typeLabel(c.interviewType)} · {humanize(c.difficulty)} · {c.durationMinutes} min · {humanize(c.mode)}
              </p>
            </div>
            <Button
              className="px-3 py-1.5"
              onClick={() => startSetup(c.id)}
              loading={startFrom.isPending && startFrom.variables === c.id}
              disabled={limitReached || startFrom.isPending}
            >
              Start
            </Button>
            <Button variant="ghost" className="px-3 py-1.5" onClick={() => remove.mutate(c.id)} disabled={remove.isPending}>
              Delete
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function NewInterviewContent() {
  const options = useInterviewOptions();
  return (
    <>
      <PageHeader
        title="Set up your interview"
        subtitle="Choose a category and tailor it. No application or portal account is needed."
      />
      {options.isPending ? (
        <p className="text-sm text-muted">
          <Spinner className="mr-2" /> Loading options…
        </p>
      ) : options.isError ? (
        <Alert>{errorMessage(options.error, "Could not load interview options.")}</Alert>
      ) : (
        <>
          <QuotaBanner />
          <SavedSetups />
          <SetupFormView options={options.data} />
        </>
      )}
    </>
  );
}

export default function NewInterviewPage() {
  return (
    <AppShell>
      <NewInterviewContent />
    </AppShell>
  );
}
