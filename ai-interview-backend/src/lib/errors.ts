export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'EMAIL_TAKEN'
  | 'INVALID_CREDENTIALS'
  | 'RATE_LIMITED'
  | 'SESSION_BUSY'
  | 'SESSION_NOT_ACTIVE'
  | 'QUESTION_MISMATCH'
  | 'ANSWER_PENDING'
  | 'QUOTA_EXCEEDED'
  | 'QUESTION_LIMIT_REACHED'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'AI_PROVIDER_ERROR'
  | 'AI_OUTPUT_INVALID'
  | 'TTS_UNAVAILABLE'
  | 'TTS_NOT_CONFIGURED'
  | 'STT_NOT_CONFIGURED'
  | 'STT_FAILED'
  | 'IMAGE_GENERATION_DISABLED'
  | 'EVALUATION_NOT_ALLOWED'
  | 'EVALUATION_FAILED'
  | 'REPORT_NOT_AVAILABLE'
  | 'PROCTORING_DISABLED'
  | 'PROCTORING_CONSENT_REQUIRED'
  | 'RECORDING_NOT_ACTIVE'
  | 'RECORDING_NOT_READY'
  | 'PAYLOAD_TOO_LARGE'
  | 'MEDIA_TOKEN_INVALID'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  validation: (details: unknown, message = 'Request validation failed') =>
    new AppError(400, 'VALIDATION_ERROR', message, details),
  unauthorized: (message = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', message),
  forbidden: (message = 'You do not have access to this resource') => new AppError(403, 'FORBIDDEN', message),
  notFound: (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`),
  conflict: (code: ErrorCode, message: string, details?: unknown, retryable = false) =>
    new AppError(409, code, message, details, retryable),
  rateLimited: (retryAfter: number) =>
    new AppError(429, 'RATE_LIMITED', 'Too many requests', { retryAfterSeconds: retryAfter }, true),
  provider: (message: string, details?: unknown) => new AppError(502, 'AI_PROVIDER_ERROR', message, details, true),
};
