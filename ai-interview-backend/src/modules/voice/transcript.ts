export const MAX_ANSWER_CHARS = 8000;

/**
 * Normalises a candidate answer before persistence. It removes control characters and
 * collapses whitespace runs, which matters for speech-recognition transcripts, and enforces
 * the length limit. It never changes wording: the stored answer is what the candidate said.
 */
export function normaliseTranscript(content: string, _inputMode: 'text' | 'voice'): string {
  return content
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_ANSWER_CHARS);
}
