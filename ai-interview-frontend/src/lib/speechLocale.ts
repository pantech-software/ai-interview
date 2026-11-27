/**
 * Speech-recognition locales. The Web Speech API needs a BCP-47 locale ("en-US"), not the bare
 * interview language code ("en"); a bare code makes some engines pick a poor default model.
 * The first entry per language is the default.
 */
export const SPEECH_LOCALES: Record<string, { value: string; label: string }[]> = {
  en: [
    { value: "en-US", label: "English (US)" },
    { value: "en-GB", label: "English (UK)" },
    { value: "en-IN", label: "English (India)" },
    { value: "en-AU", label: "English (Australia)" },
  ],
  hi: [{ value: "hi-IN", label: "Hindi (India)" }],
  bn: [
    { value: "bn-IN", label: "Bengali (India)" },
    { value: "bn-BD", label: "Bengali (Bangladesh)" },
  ],
};

/** The recognition locale for an interview language, honouring a valid user override. */
export function speechLocaleFor(language: string, override?: string | null): string {
  const options = SPEECH_LOCALES[language];
  if (!options) return language;
  if (override && options.some((o) => o.value === override)) return override;
  return options[0]!.value;
}
