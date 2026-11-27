/**
 * Repeated-question detection. Language-agnostic token similarity: the questions are
 * normalised, stop-words (English) removed, and compared with Jaccard similarity plus a
 * containment check, so that light rephrasings of an earlier question are caught.
 */
const STOP_WORDS = new Set(
  (
    'a an the and or but if of to in on at by for with about into from as is are was were be been being do does did ' +
    'can could would should will shall may might must you your yours we our i me my it its this that these those ' +
    'what which who whom whose when where why how tell me please describe explain give example share some any ' +
    'there their them they he she his her so than then just also more most very really quite let lets'
  ).split(/\s+/),
);

export function normaliseText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function contentTokens(text: string): Set<string> {
  const tokens = normaliseText(text)
    .split(' ')
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t))
    // light stemming so "designing"/"design" and "systems"/"system" match
    .map((t) => t.replace(/(ing|ed|es|s)$/u, ''))
    .filter(Boolean);
  // Scripts without spaces (e.g. CJK) produce one long token; fall back to character bigrams.
  if (tokens.length <= 1 && normaliseText(text).length > 12) {
    const s = normaliseText(text).replace(/\s/g, '');
    const grams = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) grams.add(s.slice(i, i + 2));
    return grams;
  }
  return new Set(tokens);
}

export function similarity(a: string, b: string): number {
  const na = normaliseText(a);
  const nb = normaliseText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ta = contentTokens(a);
  const tb = contentTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const jaccard = inter / (ta.size + tb.size - inter);
  // Containment: a short question fully contained in a previous one is also a repeat.
  const containment = inter / Math.min(ta.size, tb.size);
  return Math.max(jaccard, Math.min(ta.size, tb.size) >= 4 ? containment * 0.85 : 0);
}

export const REPETITION_THRESHOLD = 0.7;

export function findRepetition(
  candidate: string,
  previous: string[],
  threshold = REPETITION_THRESHOLD,
): { index: number; question: string; score: number } | null {
  let best: { index: number; question: string; score: number } | null = null;
  previous.forEach((q, index) => {
    const score = similarity(candidate, q);
    if (score >= threshold && (!best || score > best.score)) best = { index, question: q, score };
  });
  return best;
}
