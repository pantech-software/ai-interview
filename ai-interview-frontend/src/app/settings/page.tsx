"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { InterviewerAvatar } from "@/components/interview/InterviewerAvatar";
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Select } from "@/components/ui";
import { qk, useAvatarUrl, useImageStatus, useInterviewOptions, useVoiceStatus } from "@/hooks/queries";
import { api } from "@/lib/api";
import { errorMessage, fieldErrors } from "@/lib/errors";
import type { InputMode, LanguageCode, User, UserPreferences, VoiceTestResult } from "@/lib/types";
import { useAuthStore } from "@/stores/auth";

function PreferencesForm({ user }: { user: User }) {
  const options = useInterviewOptions();
  const [prefs, setPrefs] = useState<UserPreferences>(user.preferences);
  const [saved, setSaved] = useState(false);

  const save = useMutation({
    mutationFn: () => api.updateMe({ preferences: prefs }),
    onSuccess: ({ user }) => {
      useAuthStore.getState().setUser(user);
      setSaved(true);
    },
  });
  const errs = fieldErrors(save.error);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSaved(false);
    save.mutate();
  }

  const languages = options.data?.languages ?? [
    { value: "en" as const, label: "English" },
    { value: "bn" as const, label: "Bengali" },
    { value: "hi" as const, label: "Hindi" },
  ];

  return (
    <Card>
      <h2 className="mb-4 font-medium">Interview preferences</h2>
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
        {saved && <Alert tone="success">Preferences saved.</Alert>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Default interview language" htmlFor="language" error={errs.language}>
            <Select
              id="language"
              value={prefs.language}
              onChange={(e) => setPrefs({ ...prefs, language: e.target.value as LanguageCode })}
            >
              {languages.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Default interview mode" htmlFor="inputMode" error={errs.inputMode}>
            <Select
              id="inputMode"
              value={prefs.inputMode}
              onChange={(e) => setPrefs({ ...prefs, inputMode: e.target.value as InputMode })}
            >
              <option value="text">Text</option>
              <option value="voice">Voice</option>
            </Select>
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={prefs.autoPlayVoice}
            onChange={(e) => setPrefs({ ...prefs, autoPlayVoice: e.target.checked })}
          />
          Read interviewer questions aloud automatically in voice interviews
        </label>
        <div>
          <Button type="submit" loading={save.isPending}>
            Save preferences
          </Button>
        </div>
      </form>
    </Card>
  );
}

const CHECK_LABELS: Record<VoiceTestResult["checks"][number]["name"], string> = {
  api_key: "API key",
  voice: "Voice access",
  model: "Model",
  synthesis: "Audio generation",
};

/**
 * Runs the server's real ElevenLabs voice test and plays the returned audio. Playback happens
 * inside the click handler's async chain, which browsers accept as a user gesture.
 */
function VoiceTest() {
  const qc = useQueryClient();
  const [playback, setPlayback] = useState<"idle" | "playing" | "played" | "failed">("idle");
  const test = useMutation({
    mutationFn: api.testVoice,
    onSuccess: async (r) => {
      void qc.invalidateQueries({ queryKey: qk.voiceStatus });
      if (!r.audio) return;
      const audio = new Audio(`data:${r.audio.contentType};base64,${r.audio.base64}`);
      audio.onended = () => setPlayback("played");
      audio.onerror = () => setPlayback("failed");
      setPlayback("playing");
      try {
        await audio.play();
      } catch {
        setPlayback("failed");
      }
    },
  });
  const r = test.data;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-line p-3" data-testid="voice-test">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-sm">Test the interviewer voice</span>
        <Button
          type="button"
          variant="secondary"
          loading={test.isPending}
          onClick={() => {
            setPlayback("idle");
            test.mutate();
          }}
        >
          {r ? "Retry voice" : "Test voice"}
        </Button>
      </div>
      {test.isError && <Alert>{errorMessage(test.error, "The voice test could not run.")}</Alert>}
      {r && (
        <ul className="flex flex-col gap-1 text-xs">
          {r.checks.map((c) => (
            <li key={c.name}>
              <span className={c.ok === true ? "text-success" : c.ok === false ? "text-warning" : "text-muted"}>
                {c.ok === true ? "✓" : c.ok === false ? "✗" : "–"} {CHECK_LABELS[c.name]}:
              </span>{" "}
              <span className="text-muted">{c.detail}</span>
            </li>
          ))}
          {r.audio && (
            <li>
              <span className={playback === "failed" ? "text-warning" : playback === "played" ? "text-success" : "text-muted"}>
                {playback === "failed" ? "✗" : playback === "played" ? "✓" : "…"} Browser playback:
              </span>{" "}
              <span className="text-muted">
                {playback === "playing" ? "playing…" : playback === "played" ? "played to the end." : playback === "failed" ? "this browser could not play the audio." : ""}
              </span>
            </li>
          )}
          {!r.ok && r.reason && <li className="text-warning">{r.reason}</li>}
        </ul>
      )}
    </div>
  );
}

function VoiceStatusCard() {
  const status = useVoiceStatus();
  const [speechSupported, setSpeechSupported] = useState(false);
  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    // Feature detection must run on the client only (avoids a hydration mismatch).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSpeechSupported(!!(w.SpeechRecognition ?? w.webkitSpeechRecognition));
  }, []);
  return (
    <Card>
      <h2 className="mb-4 font-medium">Voice</h2>
      {status.isError && <Alert>{errorMessage(status.error, "Could not load voice status.")}</Alert>}
      <dl className="flex flex-col gap-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <dt className="mr-auto">
            Interviewer voice{status.data ? ` (ElevenLabs · ${status.data.tts.voice || "no voice set"})` : ""}
          </dt>
          <dd>
            {status.data ? (
              <Badge className={status.data.tts.available ? "border-success/40 text-success" : "border-warning/40 text-warning"}>
                {status.data.tts.available ? "Available" : "Unavailable"}
              </Badge>
            ) : (
              "…"
            )}
          </dd>
        </div>
        {status.data && !status.data.tts.available && status.data.tts.reason && (
          <p className="text-xs text-muted">{status.data.tts.reason} Interviews still work in text.</p>
        )}
        <VoiceTest />

        <div className="flex flex-wrap items-center gap-2">
          <dt className="mr-auto">Speech input (this browser)</dt>
          <dd>
            <Badge className={speechSupported ? "border-success/40 text-success" : "border-warning/40 text-warning"}>
              {speechSupported ? "Supported" : "Not supported"}
            </Badge>
          </dd>
        </div>
        {!speechSupported && (
          <p className="text-xs text-muted">Speech input uses the browser&apos;s Web Speech API (e.g. Chrome or Edge). You can always type.</p>
        )}
      </dl>
    </Card>
  );
}

function AvatarCard({ user }: { user: User }) {
  const imageStatus = useImageStatus();
  const avatarUrl = useAvatarUrl();
  const qc = useQueryClient();
  const [style, setStyle] = useState("");

  const refreshUser = async () => {
    const { user: fresh } = await api.me();
    useAuthStore.getState().setUser(fresh);
    await qc.invalidateQueries({ queryKey: qk.avatar(fresh.id) });
  };
  const generate = useMutation({
    mutationFn: () => api.generateAvatar(style.trim() || undefined),
    onSuccess: refreshUser,
  });
  const remove = useMutation({ mutationFn: () => api.deleteAvatar(), onSuccess: refreshUser });

  if (!imageStatus.data?.enabled) return null;

  return (
    <Card>
      <h2 className="mb-1 font-medium">Interviewer avatar (optional)</h2>
      <p className="mb-4 text-sm text-muted">
        Generate a custom picture for your AI interviewer. This is purely visual; interviews work the same without it.
      </p>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <InterviewerAvatar imageUrl={avatarUrl} state={generate.isPending ? "thinking" : "idle"} size={96} />
        <div className="flex flex-1 flex-col gap-3">
          {generate.isError && <Alert>{errorMessage(generate.error, "Avatar generation failed.")}</Alert>}
          {remove.isError && <Alert>{errorMessage(remove.error)}</Alert>}
          <Field label="Style (optional)" htmlFor="avatar-style" hint="For example: “friendly professional, watercolour”.">
            <Input id="avatar-style" maxLength={200} value={style} onChange={(e) => setStyle(e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => generate.mutate()} loading={generate.isPending}>
              {user.hasAvatar ? "Regenerate avatar" : "Generate avatar"}
            </Button>
            {user.hasAvatar && (
              <Button variant="secondary" onClick={() => remove.mutate()} loading={remove.isPending}>
                Remove
              </Button>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}

function SettingsContent() {
  const user = useAuthStore((s) => s.user);
  if (!user) return null;
  return (
    <>
      <PageHeader title="Settings" subtitle="Interview defaults, voice and appearance." />
      <div className="flex flex-col gap-6">
        <PreferencesForm key={user.id} user={user} />
        <VoiceStatusCard />
        <AvatarCard user={user} />
      </div>
    </>
  );
}

export default function SettingsPage() {
  return (
    <AppShell>
      <SettingsContent />
    </AppShell>
  );
}
