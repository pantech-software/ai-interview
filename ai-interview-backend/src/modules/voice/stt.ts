/**
 * Speech-to-text. Candidate speech is currently recognised in the browser (Web Speech API) and
 * submitted as text with inputMode "voice". This interface is the seam for a future server-side
 * STT provider (e.g. a dedicated transcription API); until one is configured, the transcribe
 * endpoint reports STT_NOT_CONFIGURED instead of pretending to work.
 */
export interface STTResult {
  text: string;
  language?: string;
  durationMs?: number;
}

export interface STTProvider {
  readonly name: string;
  transcribe(audio: Buffer, opts: { contentType: string; language?: string; signal: AbortSignal }): Promise<STTResult>;
}

let provider: STTProvider | null = null;

export function getSTTProvider(): STTProvider | null {
  return provider;
}

/** Register a server-side STT provider (tests or a future integration). */
export function setSTTProvider(p: STTProvider | null) {
  provider = p;
}
