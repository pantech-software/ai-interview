// Mirrors ARCHITECTURE.md §4 — the backend REST contract. Keep in sync.

export type InputMode = "text" | "voice";
export type LanguageCode = "en" | "bn" | "hi";

export interface UserPreferences {
  language: LanguageCode;
  inputMode: InputMode;
  autoPlayVoice: boolean;
  voiceId: string | null;
}

export interface User {
  id: string;
  name: string;
  email: string | null;
  isGuest: boolean;
  /** candidate takes interviews; reviewer/admin may review proctoring recordings. */
  role: "candidate" | "reviewer" | "admin";
  hasAvatar: boolean;
  preferences: UserPreferences;
  createdAt: string;
}

export interface AuthResponse {
  user: User;
  accessToken: string;
}

export type InterviewType =
  | "university_admission"
  | "job"
  | "technical"
  | "visa"
  | "general";

export type Difficulty = "beginner" | "intermediate" | "advanced";
export type InterviewMode = "voice" | "text";
export type DurationMinutes = 10 | 15 | 30;

export interface ConfigInput {
  title?: string;
  interviewType: InterviewType;
  subject: string;
  targetOrganization?: string;
  role?: string;
  difficulty: Difficulty;
  language: LanguageCode;
  mode: InterviewMode;
  durationMinutes: DurationMinutes;
  maxQuestions?: number;
  background?: string;
  /** Webcam monitoring + recording, after the candidate's consent. */
  proctored?: boolean;
}

/** Resolved configuration (saved setup or session snapshot). */
export interface ConfigSnapshot {
  title: string | null;
  interviewType: InterviewType;
  subject: string;
  targetOrganization: string | null;
  role: string | null;
  difficulty: Difficulty;
  language: LanguageCode;
  mode: InterviewMode;
  durationMinutes: number;
  maxQuestions: number;
  background: string;
  /** Webcam monitoring + recording (absent on sessions created before proctoring existed). */
  proctored?: boolean;
}

export interface InterviewConfig extends ConfigSnapshot {
  id: string;
  createdAt: string;
}

export interface OptionItem<V extends string = string> {
  value: V;
  label: string;
  description?: string;
}

export interface InterviewTypeOption extends OptionItem<InterviewType> {
  description: string;
  subjectLabel: string;
  subjectPlaceholder: string;
  organizationLabel: string;
  roleLabel: string;
}

export interface InterviewOptions {
  types: InterviewTypeOption[];
  difficulties: OptionItem<Difficulty>[];
  languages: OptionItem<LanguageCode>[];
  modes: OptionItem<InterviewMode>[];
  durations: number[];
  defaultMaxQuestions: Record<string, number>;
  questionLimit: { min: number; max: number };
}

export type SessionStatus =
  | "created"
  | "in_progress"
  | "completed"
  | "ended_early"
  | "abandoned";

export type EvaluationStatus =
  | "none"
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped";

export type CoverageStatus = "pending" | "in_progress" | "covered" | "skipped";

export interface CoverageItem {
  id: string;
  title: string;
  status: CoverageStatus;
}

export interface Session {
  id: string;
  status: SessionStatus;
  evaluationStatus: EvaluationStatus;
  endReason: string | null;
  config: ConfigSnapshot;
  questionCount: number;
  maxQuestions: number;
  durationMinutes: number;
  currentTopicId: string | null;
  messageCount: number;
  startedAt: string | null;
  endsAt: string | null;
  completedAt: string | null;
  pendingQuestionMessageId: string | null;
  processing: boolean;
  coverage: CoverageItem[];
  overallScore: number | null;
  createdAt: string;
  updatedAt: string;
}

export type MessageRole = "interviewer" | "candidate";
export type MessageKind = "question" | "follow_up" | "closing" | "answer";

export interface Message {
  id: string;
  sessionId: string;
  seq: number;
  role: MessageRole;
  kind: MessageKind;
  content: string;
  questionNumber: number | null;
  topicId: string | null;
  inputMode: InputMode | null;
  createdAt: string;
}

export interface SessionDetail {
  session: Session;
  messages: Message[];
}

export interface AnswerResponse {
  session: Session;
  answer: Message;
  interviewerMessage: Message;
  completed: boolean;
}

export interface SessionList {
  items: Session[];
  total: number;
  page: number;
  limit: number;
}

export interface DimensionScore {
  score: number;
  comment: string;
  evidence: string[];
}

export interface QuestionFeedback {
  questionMessageId: string;
  questionNumber: number;
  question: string;
  answer: string | null;
  answerSummary: string;
  score: number;
  feedback: string;
  idealAnswerPoints: string[];
}

export interface Report {
  id: string;
  sessionId: string;
  overallScore: number;
  isPartial: boolean;
  dimensions: {
    communication: DimensionScore;
    relevance: DimensionScore;
    completeness: DimensionScore;
    subjectUnderstanding: DimensionScore;
    criticalThinking: DimensionScore;
  };
  summary: string;
  strengths: string[];
  weaknesses: string[];
  missingInformation: string[];
  questionFeedback: QuestionFeedback[];
  recommendations: {
    title: string;
    detail: string;
    priority: "high" | "medium" | "low";
  }[];
  practiceTopics: string[];
  model?: string;
  createdAt: string;
}

export interface UserStats {
  totalInterviews: number;
  completed: number;
  inProgress: number;
  endedEarly: number;
  evaluated: number;
  averageScore: number | null;
  bestScore: number | null;
  byType: { interviewType: InterviewType; count: number; averageScore: number | null }[];
  recent: Session[];
}

export interface VoiceStatus {
  tts: { available: boolean; provider: "elevenlabs"; model: string; voice: string; reason: string | null };
  stt: { provider: "browser"; serverAvailable: boolean };
}

/** POST /voice/test: real ElevenLabs check of the server's key, voice and model. */
export interface VoiceTestResult {
  ok: boolean;
  provider: "elevenlabs";
  model: string;
  voice: string;
  /** ok null = not checked (the key lacks the read permission for it). */
  checks: { name: "api_key" | "voice" | "model" | "synthesis"; ok: boolean | null; detail: string }[];
  reason: string | null;
  audio: { base64: string; contentType: string; bytes: number; latencyMs: number } | null;
}

export interface ImageStatus {
  enabled: boolean;
  model: string;
}

export interface UsageSummary {
  totals: {
    calls: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    ttsCharacters: number;
    images: number;
  };
  byOperation: Record<string, unknown>[];
}

export type ProcessingStage = "planning" | "analyzing" | "generating" | "evaluating" | "idle";

/** GET /interviews/quota — today's interview allowance (server-side calendar day). */
export interface InterviewQuota {
  accountType: "guest" | "user";
  limit: number;
  used: number;
  remaining: number;
  limitedBy: "account" | "network" | null;
  day: string;
  resetsAt: string;
  timezone: string;
}
