import type {
  ConfigInput,
  Difficulty,
  DurationMinutes,
  InterviewMode,
  InterviewOptions,
  InterviewType,
  LanguageCode,
} from "./types";

/** Raw interview-setup form state (strings as typed by the user). */
export interface SetupForm {
  interviewType: InterviewType;
  subject: string;
  targetOrganization: string;
  role: string;
  difficulty: Difficulty;
  language: LanguageCode;
  mode: InterviewMode;
  durationMinutes: number;
  maxQuestions: string;
  background: string;
  title: string;
  /** Webcam monitoring + recording (the server's PROCTORING_MODE can force it on or off). */
  proctored: boolean;
}

export const LIMITS = { subject: 200, organization: 200, role: 200, background: 4000, title: 120 } as const;

export function initialSetupForm(
  options: InterviewOptions,
  prefs?: { language?: string; inputMode?: InterviewMode },
): SetupForm {
  const lang = options.languages.find((l) => l.value === prefs?.language)?.value ?? options.languages[0]?.value ?? "en";
  return {
    interviewType: options.types[0]?.value ?? "general",
    subject: "",
    targetOrganization: "",
    role: "",
    difficulty: options.difficulties.find((d) => d.value === "intermediate")?.value ?? options.difficulties[0]?.value ?? "intermediate",
    language: lang,
    mode: prefs?.inputMode ?? "voice",
    durationMinutes: options.durations.includes(15) ? 15 : (options.durations[0] ?? 15),
    maxQuestions: "",
    background: "",
    title: "",
    proctored: true,
  };
}

export function defaultQuestionsFor(options: InterviewOptions, durationMinutes: number): number | null {
  return options.defaultMaxQuestions[String(durationMinutes)] ?? null;
}

/** Client-side validation mirroring the backend's zod schema (the backend remains authoritative). */
export function validateSetup(form: SetupForm, options: InterviewOptions): Record<string, string> {
  const errors: Record<string, string> = {};
  const subject = form.subject.trim();
  if (subject.length < 2) errors.subject = "Enter at least 2 characters.";
  else if (subject.length > LIMITS.subject) errors.subject = `Use at most ${LIMITS.subject} characters.`;
  if (form.targetOrganization.trim().length > LIMITS.organization)
    errors.targetOrganization = `Use at most ${LIMITS.organization} characters.`;
  if (form.role.trim().length > LIMITS.role) errors.role = `Use at most ${LIMITS.role} characters.`;
  if (form.background.trim().length > LIMITS.background)
    errors.background = `Use at most ${LIMITS.background} characters.`;
  if (form.title.trim().length > LIMITS.title) errors.title = `Use at most ${LIMITS.title} characters.`;
  if (!options.types.some((t) => t.value === form.interviewType)) errors.interviewType = "Choose an interview type.";
  if (!options.difficulties.some((d) => d.value === form.difficulty)) errors.difficulty = "Choose a difficulty.";
  if (!options.languages.some((l) => l.value === form.language)) errors.language = "Choose a language.";
  if (!options.modes.some((m) => m.value === form.mode)) errors.mode = "Choose a mode.";
  if (!options.durations.includes(form.durationMinutes)) errors.durationMinutes = "Choose a duration.";
  if (form.maxQuestions.trim() !== "") {
    const n = Number(form.maxQuestions);
    const { min, max } = options.questionLimit;
    if (!Number.isInteger(n) || n < min || n > max) errors.maxQuestions = `Enter a whole number from ${min} to ${max}.`;
  }
  return errors;
}

/** Builds the API payload, omitting empty optional fields. */
export function buildConfigInput(form: SetupForm): ConfigInput {
  const config: ConfigInput = {
    interviewType: form.interviewType,
    subject: form.subject.trim(),
    difficulty: form.difficulty,
    language: form.language,
    mode: form.mode,
    durationMinutes: form.durationMinutes as DurationMinutes,
    proctored: form.proctored,
  };
  const org = form.targetOrganization.trim();
  const role = form.role.trim();
  const background = form.background.trim();
  const title = form.title.trim();
  if (org) config.targetOrganization = org;
  if (role) config.role = role;
  if (background) config.background = background;
  if (title) config.title = title;
  if (form.maxQuestions.trim() !== "") config.maxQuestions = Number(form.maxQuestions);
  return config;
}
