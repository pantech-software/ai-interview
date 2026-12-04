/**
 * Proctoring data. MongoDB holds metadata only: recording bytes and evidence snapshots live in
 * object storage (modules/proctoring/storage.ts) and are referenced by storage key.
 */
import { Schema, Types, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

// ---------------------------------------------------------------------------------------------
// Event catalogue: the server decides severity from the type; the client cannot raise or lower it.
// ---------------------------------------------------------------------------------------------
export const PROCTORING_EVENT_TYPES = [
  /** BlazeFace (short + full range) found no face for a sustained period while a COCO "person" was still detected. */
  'face_missing',
  /** No face AND no COCO "person" for a sustained period. */
  'left_frame',
  /** BlazeFace found 2+ faces above threshold for a sustained period. */
  'multiple_faces',
  /** ObjectDetector found 2+ COCO "person" boxes above threshold for a sustained period. */
  'multiple_people',
  /** Head yaw/pitch from the face transformation matrix beyond threshold for a sustained period. */
  'looking_away',
  /** COCO "cell phone" with sustained confidence. */
  'phone_detected',
  /** COCO "laptop" or "tv" (monitor/screen) with sustained confidence. */
  'electronic_device',
  /** Server-side escalation: 3+ suspicious-object alerts within the repeat window. */
  'repeated_suspicious_object',
  /** Browser event: the camera track ended or stayed muted (unplugged, taken by another app). */
  'camera_unavailable',
  /** Browser event: camera permission changed to "denied" during the interview. */
  'camera_permission_revoked',
] as const;
export type ProctoringEventType = (typeof PROCTORING_EVENT_TYPES)[number];

export const SEVERITIES = ['red', 'warning'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const EVENT_SEVERITY: Record<ProctoringEventType, Severity> = {
  face_missing: 'warning',
  left_frame: 'warning',
  multiple_faces: 'red',
  multiple_people: 'red',
  looking_away: 'warning',
  phone_detected: 'red',
  electronic_device: 'warning',
  repeated_suspicious_object: 'red',
  camera_unavailable: 'warning',
  camera_permission_revoked: 'warning',
};

/** Where the alert came from: a model detection or a browser API event. Never "synthetic". */
export const EVENT_SOURCE: Record<ProctoringEventType, 'model' | 'browser' | 'server'> = {
  face_missing: 'model',
  left_frame: 'model',
  multiple_faces: 'model',
  multiple_people: 'model',
  looking_away: 'model',
  phone_detected: 'model',
  electronic_device: 'model',
  repeated_suspicious_object: 'server',
  camera_unavailable: 'browser',
  camera_permission_revoked: 'browser',
};

export const SUSPICIOUS_OBJECT_TYPES: ProctoringEventType[] = ['phone_detected', 'electronic_device'];

export const EVENT_REVIEW_STATUSES = ['pending', 'reviewed', 'confirmed', 'dismissed'] as const;
export type EventReviewStatus = (typeof EVENT_REVIEW_STATUSES)[number];

export const SESSION_REVIEW_STATUSES = ['pending', 'in_review', 'reviewed'] as const;

// ---------------------------------------------------------------------------------------------
// proctoring_sessions: one per proctored interview session
// ---------------------------------------------------------------------------------------------
const ProctoringSessionSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    consent: {
      type: new Schema(
        {
          acceptedAt: { type: Date, required: true },
          version: { type: String, required: true },
          disclosures: { type: [String], default: [] },
          ip: { type: String, default: null },
          userAgent: { type: String, default: null },
        },
        { _id: false },
      ),
      required: true,
    },
    /** Models the candidate's browser reported using (for the report; detection runs locally). */
    client: {
      type: new Schema(
        {
          faceModel: String,
          objectModel: String,
          userAgent: String,
          reportedAt: Date,
        },
        { _id: false },
      ),
      default: null,
    },
    counts: {
      type: new Schema({ red: { type: Number, default: 0 }, warning: { type: Number, default: 0 } }, { _id: false }),
      default: () => ({}),
    },
    reviewStatus: { type: String, enum: SESSION_REVIEW_STATUSES, default: 'pending' },
    reviewedBy: { type: Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    /** Media (recordings + snapshots) is deleted after this date. null = keep. */
    retainUntil: { type: Date, default: null },
    mediaDeletedAt: { type: Date, default: null },
    mediaDeletedReason: { type: String, default: null },
  },
  { timestamps: true, collection: 'proctoring_sessions' },
);
ProctoringSessionSchema.index({ sessionId: 1 }, { unique: true });
ProctoringSessionSchema.index({ userId: 1, createdAt: -1 });
ProctoringSessionSchema.index({ createdAt: -1 });
ProctoringSessionSchema.index({ retainUntil: 1 }, { partialFilterExpression: { mediaDeletedAt: null } });

export type ProctoringSessionDoc = HydratedDocument<InferSchemaType<typeof ProctoringSessionSchema>>;
export const ProctoringSession = model('ProctoringSession', ProctoringSessionSchema);

// ---------------------------------------------------------------------------------------------
// recording_segments: one per MediaRecorder run (a page reload or camera reconnect starts a new one)
// ---------------------------------------------------------------------------------------------
export const SEGMENT_STATUSES = ['recording', 'finalizing', 'ready', 'partial', 'failed', 'deleted'] as const;
export type SegmentStatus = (typeof SEGMENT_STATUSES)[number];

const RecordingSegmentSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    index: { type: Number, required: true, min: 0 },
    mimeType: { type: String, required: true },
    /** Client wall-clock time of the MediaRecorder "start" event (video offset 0). */
    startedAt: { type: Date, required: true },
    serverStartedAt: { type: Date, default: () => new Date() },
    endedAt: { type: Date, default: null },
    /** Duration of the media (client-reported, else the highest chunk end offset received). */
    durationMs: { type: Number, default: 0 },
    status: { type: String, enum: SEGMENT_STATUSES, default: 'recording' },
    endReason: { type: String, default: null },
    expectedChunks: { type: Number, default: null },
    receivedChunks: { type: Number, default: 0 },
    receivedBytes: { type: Number, default: 0 },
    maxChunkEndOffsetMs: { type: Number, default: 0 },
    lastChunkAt: { type: Date, default: null },
    missingChunks: { type: [Number], default: [] },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    hasAudio: { type: Boolean, default: true },
    storageDriver: { type: String, default: null },
    storageKey: { type: String, default: null },
    bytes: { type: Number, default: 0 },
    /** True when ffmpeg remuxed the file (duration + cues written, so the player can seek). */
    seekable: { type: Boolean, default: false },
    /**
     * Chunks are deleted only after a gap-free assembly whose expected chunk count the client
     * confirmed. Until then they are kept, so late uploads (after a crash or outage) can still
     * be merged by re-finalizing.
     */
    chunksPurged: { type: Boolean, default: false },
    finalizeAttempts: { type: Number, default: 0 },
    finalizingAt: { type: Date, default: null },
    finalizedAt: { type: Date, default: null },
    finalizeError: { type: String, default: null },
  },
  { timestamps: true, collection: 'recording_segments' },
);
RecordingSegmentSchema.index({ sessionId: 1, index: 1 }, { unique: true });
RecordingSegmentSchema.index({ status: 1, lastChunkAt: 1 });

export type RecordingSegmentDoc = HydratedDocument<InferSchemaType<typeof RecordingSegmentSchema>>;
export const RecordingSegment = model('RecordingSegment', RecordingSegmentSchema);

// ---------------------------------------------------------------------------------------------
// recording_chunks: uploaded MediaRecorder chunks awaiting assembly
// ---------------------------------------------------------------------------------------------
const RecordingChunkSchema = new Schema(
  {
    segmentId: { type: Types.ObjectId, ref: 'RecordingSegment', required: true },
    sessionId: { type: Types.ObjectId, required: true },
    seq: { type: Number, required: true, min: 0 },
    size: { type: Number, required: true },
    sha256: { type: String, required: true },
    storageKey: { type: String, required: true },
    endOffsetMs: { type: Number, default: null },
  },
  { timestamps: true, collection: 'recording_chunks' },
);
RecordingChunkSchema.index({ segmentId: 1, seq: 1 }, { unique: true });
RecordingChunkSchema.index({ sessionId: 1 });

export const RecordingChunk = model('RecordingChunk', RecordingChunkSchema);

// ---------------------------------------------------------------------------------------------
// proctoring_events: alerts (model detections and browser events), with human review state
// ---------------------------------------------------------------------------------------------
const ReviewHistorySchema = new Schema(
  {
    status: { type: String, enum: EVENT_REVIEW_STATUSES, required: true },
    reviewerId: { type: Types.ObjectId, ref: 'User', required: true },
    reviewerName: { type: String, default: '' },
    note: { type: String, default: '' },
    at: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

const ProctoringEventSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    /** Client-generated id: retries of the same alert are idempotent. */
    clientEventId: { type: String, required: true },
    type: { type: String, enum: PROCTORING_EVENT_TYPES, required: true },
    severity: { type: String, enum: SEVERITIES, required: true },
    source: { type: String, enum: ['model', 'browser', 'server'], required: true },
    startedAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
    /** Peak model confidence 0–1 (null for absence-type and browser events). */
    confidence: { type: Number, default: null, min: 0, max: 1 },
    /** n-th occurrence of this event type in the session. */
    occurrence: { type: Number, default: 1 },
    details: { type: Schema.Types.Mixed, default: {} },
    segmentId: { type: Types.ObjectId, ref: 'RecordingSegment', default: null },
    /** Offset into the segment's media where the alert started. */
    videoOffsetMs: { type: Number, default: null },
    snapshot: {
      type: new Schema(
        { storageKey: String, contentType: String, bytes: Number, capturedAt: Date },
        { _id: false },
      ),
      default: null,
    },
    reviewStatus: { type: String, enum: EVENT_REVIEW_STATUSES, default: 'pending' },
    reviewHistory: { type: [ReviewHistorySchema], default: [] },
  },
  { timestamps: true, collection: 'proctoring_events' },
);
ProctoringEventSchema.index({ sessionId: 1, clientEventId: 1 }, { unique: true });
ProctoringEventSchema.index({ sessionId: 1, startedAt: 1 });

export type ProctoringEventDoc = HydratedDocument<InferSchemaType<typeof ProctoringEventSchema>>;
export const ProctoringEvent = model('ProctoringEvent', ProctoringEventSchema);

// ---------------------------------------------------------------------------------------------
// proctoring_review_notes: reviewer notes (append-only)
// ---------------------------------------------------------------------------------------------
const ReviewNoteSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    authorId: { type: Types.ObjectId, ref: 'User', required: true },
    authorName: { type: String, default: '' },
    eventId: { type: Types.ObjectId, ref: 'ProctoringEvent', default: null },
    text: { type: String, required: true, maxlength: 4000 },
  },
  { timestamps: true, collection: 'proctoring_review_notes' },
);
ReviewNoteSchema.index({ sessionId: 1, createdAt: 1 });
export const ReviewNote = model('ReviewNote', ReviewNoteSchema);

// ---------------------------------------------------------------------------------------------
// recording_access_logs: every reviewer access to monitoring data
// ---------------------------------------------------------------------------------------------
export const ACCESS_ACTIONS = [
  'view_session',
  'stream_recording',
  'export_report',
  'update_event',
  'add_note',
  'update_review',
  'delete_media',
] as const;

const RecordingAccessLogSchema = new Schema(
  {
    sessionId: { type: Types.ObjectId, ref: 'InterviewSession', required: true },
    reviewerId: { type: Types.ObjectId, ref: 'User', required: true },
    reviewerName: { type: String, default: '' },
    role: { type: String, default: null },
    action: { type: String, enum: ACCESS_ACTIONS, required: true },
    targetId: { type: String, default: null },
    ip: { type: String, default: null },
    userAgent: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'recording_access_logs' },
);
RecordingAccessLogSchema.index({ sessionId: 1, createdAt: -1 });
export const RecordingAccessLog = model('RecordingAccessLog', RecordingAccessLogSchema);
