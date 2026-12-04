import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes'].includes(v.toLowerCase())));

/** Empty strings in .env mean "not set". */
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ORIGINS: z.string().default('http://localhost:3001'),

  MONGODB_URI: z.string().default('mongodb://localhost:27017/ainterview?replicaSet=rs0'),
  REDIS_URL: optionalString,

  JWT_ACCESS_SECRET: z.string().min(16).default('dev-access-secret-change-me-please'),
  JWT_REFRESH_SECRET: z.string().min(16).default('dev-refresh-secret-change-me-please'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(15 * 60),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(7 * 24 * 3600),
  COOKIE_SECURE: bool.default(false),

  // ---- OpenRouter (the only LLM provider) ----
  OPENROUTER_API_KEY: optionalString,
  OPENROUTER_MODEL: z.string().trim().min(1).default('google/gemini-3.8-flash'),
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  OPENROUTER_APP_NAME: z.string().default('Portalae AI Interviewer'),
  OPENROUTER_SITE_URL: z.string().default('http://localhost:3001'),
  OPENROUTER_IMAGE_MODEL: z.string().trim().min(1).default('google/gemini-2.5-flash-image'),
  IMAGE_GENERATION_ENABLED: bool.default(false),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(45000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  /**
   * Reasoning effort sent to OpenRouter for live interview calls (plan, opening, per-answer turn,
   * closing). Gemini 3.x Flash always reasons; "low" measured ~2x faster per call with valid JSON.
   * "default" omits the parameter and lets the model decide.
   */
  LLM_REASONING_EFFORT: z.enum(['default', 'minimal', 'low', 'medium', 'high']).default('low'),
  /** Reasoning effort for the final evaluation (off the live path, so quality over speed). */
  LLM_EVALUATION_REASONING_EFFORT: z.enum(['default', 'minimal', 'low', 'medium', 'high']).default('default'),
  IMAGE_TIMEOUT_MS: z.coerce.number().int().positive().default(90000),

  // ---- ElevenLabs TTS (the only interviewer voice provider) ----
  ELEVENLABS_API_KEY: optionalString,
  /** A voice the ElevenLabs account may use through the API. Always used as configured; no fallback voice. */
  ELEVENLABS_VOICE_ID: optionalString,
  ELEVENLABS_MODEL_ID: z.string().trim().min(1).default('eleven_multilingual_v2'),
  ELEVENLABS_BASE_URL: z.string().url().default('https://api.elevenlabs.io'),
  /** Per attempt (one retry on transient errors). */
  TTS_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),

  /** Turn lock lease; renewed by a heartbeat while a turn is processing. */
  TURN_LOCK_TTL_MS: z.coerce.number().int().positive().default(45000),
  /** Upper bound on AI processing time for a single turn (no new provider attempts after it). */
  TURN_DEADLINE_MS: z.coerce.number().int().positive().default(150000),
  /** Grace period after endsAt before an unattended session is closed as timed out. */
  SESSION_EXPIRY_GRACE_MS: z.coerce.number().int().positive().default(10 * 60 * 1000),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_ANSWER_MAX: z.coerce.number().int().positive().default(30),

  // ---- Daily interview creation limits (enforced server-side; see modules/quota) ----
  /** Interviews a guest account may create per calendar day. */
  GUEST_DAILY_INTERVIEW_LIMIT: z.coerce.number().int().min(0).default(5),
  /** Interviews a registered account may create per calendar day. */
  USER_DAILY_INTERVIEW_LIMIT: z.coerce.number().int().min(0).default(10),
  /**
   * Interviews all guest accounts from one network (IP, or IPv6 /64) may create per day, so
   * starting a new guest session does not grant a fresh allowance. Unset/empty = same as
   * GUEST_DAILY_INTERVIEW_LIMIT. Raise it if many guests share one network (campus, office NAT).
   */
  GUEST_NETWORK_DAILY_INTERVIEW_LIMIT: optionalString.pipe(
    z.union([z.undefined(), z.coerce.number<string>().int().min(0)]),
  ),
  /** IANA time zone whose calendar day defines "daily". Counts reset at 00:00 in this zone. */
  INTERVIEW_LIMIT_TIMEZONE: z
    .string()
    .trim()
    .default('UTC')
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'Must be a valid IANA time zone, e.g. UTC or Asia/Kolkata'),

  // ---- Proctoring (webcam monitoring + interview recording) ----
  /**
   * off: no proctoring anywhere. optional: the candidate's setup chooses (default on in the UI).
   * required: every new interview session is proctored.
   */
  PROCTORING_MODE: z.enum(['off', 'optional', 'required']).default('optional'),
  /** Bumped whenever the consent text changes; the accepted version is stored with the consent. */
  PROCTORING_CONSENT_VERSION: z.string().trim().min(1).default('2026-12-01'),
  /** local: files under RECORDING_LOCAL_DIR (never served statically). s3: any S3-compatible bucket. */
  RECORDING_STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  RECORDING_LOCAL_DIR: z.string().trim().min(1).default('./storage/recordings'),
  S3_BUCKET: optionalString,
  S3_REGION: z.string().trim().default('us-east-1'),
  /** For R2 / MinIO / other S3-compatible stores. Empty = AWS. */
  S3_ENDPOINT: optionalString,
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
  S3_FORCE_PATH_STYLE: bool.default(false),
  /** Prefix for every object key (lets one bucket hold several environments). */
  S3_KEY_PREFIX: z.string().trim().default('proctoring/'),
  /** HMAC secret for short-lived media access tokens. Required in production. */
  MEDIA_SIGNING_SECRET: optionalString,
  /** Lifetime of a signed recording / snapshot URL. */
  RECORDING_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(600),
  RECORDING_MAX_CHUNK_BYTES: z.coerce.number().int().positive().default(16 * 1024 * 1024),
  RECORDING_MAX_SNAPSHOT_BYTES: z.coerce.number().int().positive().default(1024 * 1024),
  /** A segment that receives no chunk for this long is finalized with what arrived (browser closed). */
  RECORDING_STALE_SEGMENT_MINUTES: z.coerce.number().int().positive().default(15),
  /** Video, chunks and snapshots are deleted this many days after the interview (alert metadata, notes and the access log are kept). 0 = keep. */
  RECORDING_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
  /** Background sweeper interval (stale segments, retention). 0 disables it. */
  PROCTORING_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(60),
  /** ffmpeg binary used to remux recordings so they are seekable. Empty = ffmpeg-static if installed, else PATH. */
  FFMPEG_PATH: optionalString,
  /** Max proctoring events a single session may record per minute (spam guard). */
  PROCTORING_EVENT_RATE_PER_MINUTE: z.coerce.number().int().positive().default(30),
});

export type Env = z.infer<typeof EnvSchema>;

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || host.startsWith('127.');
  } catch {
    return false;
  }
}

function load(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error('Invalid environment configuration', parsed.error.issues);
    throw new Error('Invalid environment configuration');
  }
  const e = parsed.data;
  if (e.NODE_ENV === 'production') {
    if (e.JWT_ACCESS_SECRET.startsWith('dev-') || e.JWT_REFRESH_SECRET.startsWith('dev-')) {
      throw new Error('JWT secrets must be set in production');
    }
    if (!e.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY is required in production');
    if (e.PROCTORING_MODE !== 'off' && (!e.MEDIA_SIGNING_SECRET || e.MEDIA_SIGNING_SECRET.length < 32)) {
      throw new Error('MEDIA_SIGNING_SECRET (at least 32 characters) is required in production when proctoring is enabled');
    }
  }
  if (e.RECORDING_STORAGE_DRIVER === 's3' && !e.S3_BUCKET) {
    throw new Error('S3_BUCKET is required when RECORDING_STORAGE_DRIVER=s3');
  }
  // A localhost Redis URL copied from a local .env can never work on a hosted deploy (the
  // container has no Redis): it only produces endless reconnect errors. Fall back to the
  // in-memory store instead, and say so once.
  const deployed = e.NODE_ENV === 'production' || process.env.RENDER === 'true';
  if (deployed && e.REDIS_URL && isLocalUrl(e.REDIS_URL)) {
    console.warn(
      `[env] REDIS_URL points to this machine (${e.REDIS_URL}), but no Redis runs here: ignoring it and using the in-memory store (single instance only). Set REDIS_URL to your hosted Redis/Key Value internal URL, or remove it.`,
    );
    e.REDIS_URL = undefined;
  }
  if (e.NODE_ENV !== 'test') {
    if (!e.OPENROUTER_API_KEY) {
      console.warn('[env] OPENROUTER_API_KEY is not set: interview AI calls will fail with AI_PROVIDER_ERROR until it is configured.');
    }
    if (!e.ELEVENLABS_API_KEY || !e.ELEVENLABS_VOICE_ID) {
      console.warn('[env] ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID not set: voice output is disabled; text interviews still work.');
    }
  }
  return e;
}

export const env = load();
