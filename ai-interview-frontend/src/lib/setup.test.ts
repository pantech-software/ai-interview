import { describe, expect, it } from "vitest";
import { buildConfigInput, defaultQuestionsFor, initialSetupForm, validateSetup } from "./setup";
import type { InterviewOptions } from "./types";

const options: InterviewOptions = {
  types: (["university_admission", "job", "technical", "visa", "general"] as const).map((value) => ({
    value,
    label: value,
    description: "d",
    subjectLabel: "Subject",
    subjectPlaceholder: "e.g.",
    organizationLabel: "Organisation",
    roleLabel: "Role",
  })),
  difficulties: [
    { value: "beginner", label: "Beginner" },
    { value: "intermediate", label: "Intermediate" },
    { value: "advanced", label: "Advanced" },
  ],
  languages: [
    { value: "en", label: "English" },
    { value: "bn", label: "Bengali" },
    { value: "hi", label: "Hindi" },
  ],
  modes: [
    { value: "voice", label: "Voice" },
    { value: "text", label: "Text" },
  ],
  durations: [10, 15, 30],
  defaultMaxQuestions: { "10": 6, "15": 8, "30": 14 },
  questionLimit: { min: 3, max: 20 },
};

describe("interview setup form", () => {
  it("initialises from options and user preferences", () => {
    const f = initialSetupForm(options, { language: "bn", inputMode: "voice" });
    expect(f).toMatchObject({
      interviewType: "university_admission",
      difficulty: "intermediate",
      language: "bn",
      mode: "voice",
      durationMinutes: 15,
    });
    expect(initialSetupForm(options, { language: "fr" }).language).toBe("en");
  });

  it("validates the required subject and the bounded question limit", () => {
    const f = initialSetupForm(options);
    expect(validateSetup(f, options).subject).toBeTruthy();
    const ok = { ...f, subject: "Computer Science" };
    expect(validateSetup(ok, options)).toEqual({});
    expect(validateSetup({ ...ok, maxQuestions: "2" }, options).maxQuestions).toBeTruthy();
    expect(validateSetup({ ...ok, maxQuestions: "21" }, options).maxQuestions).toBeTruthy();
    expect(validateSetup({ ...ok, maxQuestions: "7.5" }, options).maxQuestions).toBeTruthy();
    expect(validateSetup({ ...ok, maxQuestions: "12" }, options)).toEqual({});
    expect(validateSetup({ ...ok, durationMinutes: 20 }, options).durationMinutes).toBeTruthy();
  });

  it("builds a payload without empty optional fields (and no application selection)", () => {
    const f = { ...initialSetupForm(options), subject: "  MSc Data Science  ", targetOrganization: " ", role: "" };
    const c = buildConfigInput(f);
    expect(c).toEqual({
      interviewType: "university_admission",
      subject: "MSc Data Science",
      difficulty: "intermediate",
      language: "en",
      mode: "voice", // voice-first: voice is the default interview mode
      durationMinutes: 15,
      proctored: true, // monitored + recorded by default (after the candidate's consent)
    });
    expect(Object.keys(c).some((k) => /application/i.test(k))).toBe(false);
  });

  it("includes filled optional fields", () => {
    const f = {
      ...initialSetupForm(options),
      interviewType: "job" as const,
      subject: "Backend",
      targetOrganization: "Acme",
      role: "Senior engineer",
      background: "5 years Node.js",
      maxQuestions: "10",
      title: "Mock",
    };
    expect(buildConfigInput(f)).toMatchObject({
      targetOrganization: "Acme",
      role: "Senior engineer",
      background: "5 years Node.js",
      maxQuestions: 10,
      title: "Mock",
    });
  });

  it("derives the default question count from the duration", () => {
    expect(defaultQuestionsFor(options, 30)).toBe(14);
    expect(defaultQuestionsFor(options, 12)).toBeNull();
  });
});
