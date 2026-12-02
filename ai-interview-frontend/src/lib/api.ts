import { ApiClient, toApiError } from "./apiClient";
import { API_URL } from "./config";
import { useAuthStore } from "@/stores/auth";
import type {
  AnswerResponse,
  AuthResponse,
  ConfigInput,
  ImageStatus,
  InputMode,
  InterviewConfig,
  InterviewQuota,
  InterviewOptions,
  Report,
  Session,
  SessionDetail,
  SessionList,
  SessionStatus,
  UsageSummary,
  User,
  UserPreferences,
  UserStats,
  VoiceStatus,
  VoiceTestResult,
} from "./types";

export const apiClient = new ApiClient({
  baseUrl: API_URL,
  getToken: () => useAuthStore.getState().accessToken,
  onRefreshed: (auth) => useAuthStore.getState().setAuth(auth),
  onAuthFailure: () => useAuthStore.getState().clear(),
});

const json = <T>(path: string, opts?: Parameters<ApiClient["request"]>[1]) =>
  apiClient.request<T>(path, opts);

/** Fetches a binary response (audio / image) as a Blob, mapping error envelopes to ApiError. */
async function blob(path: string, opts: Parameters<ApiClient["fetchResponse"]>[1]): Promise<Blob> {
  const res = await apiClient.fetchResponse(path, opts);
  if (!res.ok) {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    throw toApiError(res.status, body);
  }
  return res.blob();
}

export type ReportResult =
  | { ready: true; report: Report }
  | { ready: false; status: string };

const S = "/interviews/sessions";

export const api = {
  // Auth
  register: (body: { name: string; email: string; password: string }) =>
    json<AuthResponse>("/auth/register", { method: "POST", body, retryOn401: false }),
  login: (body: { email: string; password: string }) =>
    json<AuthResponse>("/auth/login", { method: "POST", body, auth: false }),
  guest: () => json<AuthResponse>("/auth/guest", { method: "POST", body: {}, auth: false }),
  refresh: () => apiClient.refresh(),
  logout: () => json<void>("/auth/logout", { method: "POST", auth: false }),

  // Users
  me: () => json<{ user: User }>("/users/me"),
  updateMe: (body: { name?: string; preferences?: Partial<UserPreferences> }) =>
    json<{ user: User }>("/users/me", { method: "PATCH", body }),
  changePassword: (body: { currentPassword: string; newPassword: string }) =>
    json<void>("/users/me/password", { method: "POST", body }),
  stats: () => json<{ stats: UserStats }>("/users/me/stats"),
  deleteMe: () => json<void>("/users/me", { method: "DELETE" }),

  // Interview options & setup
  interviewOptions: () => json<{ options: InterviewOptions }>("/interviews/options"),
  listSetups: () => json<{ configs: InterviewConfig[] }>("/interviews/setup"),
  createSetup: (body: ConfigInput) =>
    json<{ config: InterviewConfig }>("/interviews/setup", { method: "POST", body }),
  deleteSetup: (id: string) => json<void>(`/interviews/setup/${id}`, { method: "DELETE" }),

  // Sessions
  /**
   * Creates an interview (consumes one daily slot). Reusing the same idempotency key for a retry
   * returns the already-created interview instead of consuming another slot.
   */
  createSession: (body: { configId: string } | { config: ConfigInput }, idempotencyKey?: string) =>
    json<{ session: Session; quota?: InterviewQuota }>(S, {
      method: "POST",
      body,
      ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
    }),
  quota: () => json<{ quota: InterviewQuota }>("/interviews/quota"),
  listSessions: (params: { page?: number; limit?: number; status?: SessionStatus } = {}) => {
    const qs = new URLSearchParams();
    if (params.page) qs.set("page", String(params.page));
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.status) qs.set("status", params.status);
    const q = qs.toString();
    return json<SessionList>(`${S}${q ? `?${q}` : ""}`);
  },
  getSession: (id: string) => json<SessionDetail>(`${S}/${id}`),
  startSession: (id: string, idempotencyKey: string) =>
    json<SessionDetail>(`${S}/${id}/start`, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
    }),
  submitAnswer: (
    id: string,
    idempotencyKey: string,
    body: { questionMessageId: string; content: string; inputMode: InputMode },
  ) =>
    json<AnswerResponse>(`${S}/${id}/answer`, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body,
    }),
  /** Resumes an answer that was saved but whose interviewer reply failed (no key needed). */
  retryTurn: (id: string) => json<AnswerResponse>(`${S}/${id}/retry`, { method: "POST" }),
  completeSession: (id: string, reason?: string) =>
    json<SessionDetail>(`${S}/${id}/complete`, {
      method: "POST",
      body: reason ? { reason } : {},
    }),
  evaluate: (id: string) => json<{ session: Session }>(`${S}/${id}/evaluate`, { method: "POST" }),
  /** 200 → report, 202 → still pending. */
  getReport: async (id: string): Promise<ReportResult> => {
    const res = await apiClient.requestRaw<{ report?: Report; status?: string }>(`${S}/${id}/report`);
    if (res.status === 202 || !res.data?.report) {
      return { ready: false, status: res.data?.status ?? "pending" };
    }
    return { ready: true, report: res.data.report };
  },

  // Voice
  voiceStatus: () => json<VoiceStatus>("/voice/status"),
  /** Speech for a stored interviewer message. The client never supplies the text. */
  tts: (sessionId: string, messageId: string, signal?: AbortSignal) =>
    blob("/voice/tts", {
      method: "POST",
      body: { sessionId, messageId },
      headers: { Accept: "audio/mpeg, audio/*" },
      signal,
    }),
  /** Real ElevenLabs test with fixed server-side text; returns diagnostics and the audio. */
  testVoice: () => json<VoiceTestResult>("/voice/test", { method: "POST", body: {} }),

  // Images (optional avatar)
  imageStatus: () => json<ImageStatus>("/images/status"),
  generateAvatar: (style?: string) =>
    json<{ hasAvatar: true }>("/images/avatar", { method: "POST", body: style ? { style } : {} }),
  avatar: (signal?: AbortSignal) => blob("/images/avatar", { headers: { Accept: "image/*" }, signal }),
  deleteAvatar: () => json<void>("/images/avatar", { method: "DELETE" }),

  // Usage
  usage: () => json<{ usage: UsageSummary }>("/usage"),
};
