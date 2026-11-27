"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { InterviewerAvatar } from "@/components/interview/InterviewerAvatar";
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Select } from "@/components/ui";
import { qk, useAvatarUrl, useImageStatus, useInterviewOptions, useVoiceStatus } from "@/hooks/queries";
import { api } from "@/lib/api";
import { errorMessage, fieldErrors } from "@/lib/errors";
import type { InputMode, LanguageCode, User, UserPreferences } from "@/lib/types";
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
            Interviewer voice{status.data ? ` (Gemini · ${status.data.tts.voice})` : ""}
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
