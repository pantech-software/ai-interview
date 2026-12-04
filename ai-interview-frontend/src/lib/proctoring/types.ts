// Mirrors the backend proctoring contract (src/models/Proctoring.ts, proctoring/review routes).

export type ProctoringEventType =
  | "face_missing"
  | "left_frame"
  | "multiple_faces"
  | "multiple_people"
  | "looking_away"
  | "phone_detected"
  | "electronic_device"
  | "repeated_suspicious_object"
  | "camera_unavailable"
  | "camera_permission_revoked";

export type ClientEventType = Exclude<ProctoringEventType, "repeated_suspicious_object">;
export type Severity = "red" | "warning";
export type EventReviewStatus = "pending" | "reviewed" | "confirmed" | "dismissed";
export type SessionReviewStatus = "pending" | "in_review" | "reviewed";

/** Display only: the server assigns the authoritative severity. */
export const EVENT_SEVERITY: Record<ProctoringEventType, Severity> = {
  face_missing: "warning",
  left_frame: "warning",
  multiple_faces: "red",
  multiple_people: "red",
  looking_away: "warning",
  phone_detected: "red",
  electronic_device: "warning",
  repeated_suspicious_object: "red",
  camera_unavailable: "warning",
  camera_permission_revoked: "warning",
};

export const EVENT_LABEL: Record<ProctoringEventType, string> = {
  face_missing: "Face not detected",
  left_frame: "Candidate left the camera frame",
  multiple_faces: "Multiple faces detected",
  multiple_people: "Multiple people detected",
  looking_away: "Head turned away (prolonged)",
  phone_detected: "Mobile phone detected",
  electronic_device: "Laptop / screen detected",
  repeated_suspicious_object: "Repeated suspicious object detections",
  camera_unavailable: "Camera unavailable",
  camera_permission_revoked: "Camera permission revoked",
};

export interface ProctoringConfig {
  mode: "off" | "optional" | "required";
  consentVersion: string;
  retentionDays: number | null;
  disclosures: string[];
}

export interface ProctoringEvent {
  id: string;
  clientEventId: string;
  type: ProctoringEventType;
  severity: Severity;
  source: "model" | "browser" | "server";
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  confidence: number | null;
  occurrence: number;
  details: Record<string, unknown>;
  segmentId: string | null;
  videoOffsetMs: number | null;
  hasSnapshot: boolean;
  reviewStatus: EventReviewStatus;
  reviewHistory: { status: EventReviewStatus; reviewerId: string; reviewerName: string; note: string; at: string }[];
}

export interface CandidateProctoringStatus {
  proctored: true;
  consent: { acceptedAt: string; version: string } | null;
  counts: { red: number; warning: number };
  segments: { id: string; index: number; status: string; receivedChunks: number; expectedChunks: number | null }[];
}

export interface RecordingSegment {
  id: string;
  index: number;
  mimeType: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  status: "recording" | "finalizing" | "ready" | "partial" | "failed" | "deleted";
  endReason: string | null;
  bytes: number;
  seekable: boolean;
  missingChunks: number[];
  receivedChunks: number;
  expectedChunks: number | null;
  width: number | null;
  height: number | null;
  playable: boolean;
}

export interface ReviewListItem {
  sessionId: string;
  candidate: { id: string; name: string; email: string | null; isGuest: boolean };
  interview: {
    title: string | null;
    subject: string;
    interviewType: string;
    status: string;
    startedAt: string | null;
    completedAt: string | null;
  } | null;
  consentAt: string;
  counts: { red: number; warning: number; pendingReview: number };
  reviewStatus: SessionReviewStatus;
  recording: { segments: number; durationMs: number; statuses: string[] };
  mediaDeleted: boolean;
  createdAt: string;
}

export interface ReviewList {
  items: ReviewListItem[];
  total: number;
  page: number;
  limit: number;
}

export interface ReviewNote {
  id: string;
  authorId: string;
  authorName: string;
  eventId: string | null;
  text: string;
  createdAt: string;
}

export interface ReviewDetail {
  session: import("../types").Session;
  candidate: { id: string; name: string; email: string | null; isGuest: boolean } | null;
  proctoring: {
    consent: { acceptedAt: string; version: string; disclosures: string[] };
    client: { faceModel?: string; objectModel?: string; userAgent?: string } | null;
    counts: { red: number; warning: number };
    reviewStatus: SessionReviewStatus;
    reviewedAt: string | null;
    retainUntil: string | null;
    mediaDeletedAt: string | null;
    mediaDeletedReason: string | null;
  };
  segments: RecordingSegment[];
  events: ProctoringEvent[];
  notes: ReviewNote[];
  accessLog: { reviewerName: string; role: string | null; action: string; targetId: string | null; at: string }[];
  disclaimer: string;
}

export interface MediaGrant {
  expiresAt: string;
  segments: { id: string; url: string }[];
  snapshots: Record<string, string>;
}
