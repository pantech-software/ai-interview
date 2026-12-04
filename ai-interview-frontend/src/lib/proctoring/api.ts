import { apiClient } from "../api";
import { ApiError, toApiError } from "../apiClient";
import type { User } from "../types";
import type {
  CandidateProctoringStatus,
  EventReviewStatus,
  MediaGrant,
  ProctoringConfig,
  ProctoringEvent,
  ReviewDetail,
  ReviewList,
  ReviewNote,
  SessionReviewStatus,
} from "./types";
import type { Job, Sender } from "./uploadQueue";

const json = <T>(path: string, opts?: Parameters<typeof apiClient.request>[1]) => apiClient.request<T>(path, opts);
const P = "/proctoring";

export const proctoringApi = {
  config: () => json<{ config: ProctoringConfig }>(`${P}/config`).then((r) => r.config),
  status: (sessionId: string) =>
    json<{ proctoring: CandidateProctoringStatus }>(`${P}/sessions/${sessionId}`).then((r) => r.proctoring),
  consent: (sessionId: string, consentVersion: string) =>
    json<{ consent: { acceptedAt: string; version: string } }>(`${P}/sessions/${sessionId}/consent`, {
      method: "POST",
      body: { accepted: true, consentVersion },
    }),
  reportClient: (sessionId: string, body: { faceModel?: string; objectModel?: string }) =>
    json<void>(`${P}/sessions/${sessionId}/client`, { method: "POST", body }),
  createSegment: (
    sessionId: string,
    body: { mimeType: string; startedAt: string; width: number | null; height: number | null; hasAudio: boolean },
  ) => json<{ segment: { id: string; index: number } }>(`${P}/sessions/${sessionId}/segments`, { method: "POST", body }).then((r) => r.segment),
};

export const reviewApi = {
  list: (q: { q?: string; from?: string; to?: string; status?: "finished" | "all"; severity?: string; reviewStatus?: string; page?: number; limit?: number }) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") params.set(k, String(v));
    return json<ReviewList>(`/review/sessions?${params}`);
  },
  detail: (sessionId: string) => json<ReviewDetail>(`/review/sessions/${sessionId}`),
  media: (sessionId: string) => json<MediaGrant>(`/review/sessions/${sessionId}/media`, { method: "POST" }),
  updateEvent: (eventId: string, body: { status: EventReviewStatus; note?: string }) =>
    json<{ event: ProctoringEvent }>(`/review/events/${eventId}`, { method: "PATCH", body }).then((r) => r.event),
  addNote: (sessionId: string, body: { text: string; eventId?: string | null }) =>
    json<{ note: ReviewNote }>(`/review/sessions/${sessionId}/notes`, { method: "POST", body }).then((r) => r.note),
  setReviewStatus: (sessionId: string, reviewStatus: SessionReviewStatus) =>
    json<{ reviewStatus: SessionReviewStatus }>(`/review/sessions/${sessionId}`, { method: "PATCH", body: { reviewStatus } }),
  deleteMedia: (sessionId: string) => json<void>(`/review/sessions/${sessionId}/media`, { method: "DELETE" }),
  /** Downloads the report through the authenticated client (no public URL). */
  exportReport: async (sessionId: string, format: "json" | "csv") => {
    const res = await apiClient.fetchResponse(`/review/sessions/${sessionId}/export?format=${format}`);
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
  },
  users: (q: string) => json<{ users: User[] }>(`/admin/users?q=${encodeURIComponent(q)}`).then((r) => r.users),
  setRole: (userId: string, role: User["role"]) =>
    json<{ user: User }>(`/admin/users/${userId}/role`, { method: "PATCH", body: { role } }).then((r) => r.user),
};

/** Classifies an upload failure: retry transient problems forever, drop what the server will never accept. */
export function classifyError(err: unknown): { result: "retry" | "drop"; retryAfterMs?: number } {
  if (err instanceof ApiError) {
    if (err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500 || err.retryable) {
      const after = (err.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
      return { result: "retry", retryAfterMs: after ? after * 1000 : undefined };
    }
    // 401 after a failed refresh: keep the job; it uploads once the user signs in again.
    if (err.status === 401) return { result: "retry", retryAfterMs: 30000 };
    return { result: "drop" };
  }
  return { result: "retry" };
}

/** Maps queued jobs to the proctoring upload endpoints. */
export const sendJob: Sender = async (job: Job) => {
  try {
    const base = `${P}/sessions/${job.sessionId}`;
    switch (job.kind) {
      case "chunk":
        await apiClient.request(`${base}/segments/${job.segmentId}/chunks/${job.seq}`, {
          method: "PUT",
          rawBody: job.blob,
          headers: { "X-Chunk-End-Offset-Ms": String(Math.max(0, Math.round(job.endOffsetMs))) },
        });
        return { result: "ok" };
      case "complete":
        await apiClient.request(`${base}/segments/${job.segmentId}/complete`, {
          method: "POST",
          body: { expectedChunks: job.expectedChunks, durationMs: job.durationMs, endedAt: job.endedAt, reason: job.reason },
        });
        return { result: "ok" };
      case "event": {
        const response = await apiClient.request<{ event: ProctoringEvent; escalation: ProctoringEvent | null }>(`${base}/events`, {
          method: "POST",
          body: job.body,
        });
        return { result: "ok", response };
      }
      case "snapshot":
        await apiClient.request(`${base}/events/${job.clientEventId}/snapshot`, {
          method: "PUT",
          rawBody: job.blob,
          rawContentType: "image/jpeg",
          headers: { "X-Captured-At": job.capturedAt },
        });
        return { result: "ok" };
    }
  } catch (err) {
    return classifyError(err);
  }
};
