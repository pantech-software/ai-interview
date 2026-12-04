/**
 * /api/v1/interviews — interview options, setup (saved configurations) and sessions.
 * Every route requires authentication; every session/config lookup is scoped to the owner.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../lib/errors.js';
import { isObjectId } from '../../lib/util.js';
import { auth, parse, rateLimit, requireAuth } from '../../middleware/index.js';
import {
  DIFFICULTIES,
  INTERVIEW_TYPES,
  InterviewConfig,
  configSnapshot,
  serializeConfig,
} from '../../models/InterviewConfig.js';
import { InterviewSession, SESSION_STATUSES, serializeSession } from '../../models/InterviewSession.js';
import {
  DEFAULT_MAX_QUESTIONS,
  DIFFICULTY_INFO,
  DURATIONS,
  INTERVIEW_MODES,
  INTERVIEW_TYPE_INFO,
  LANGUAGES,
  LANGUAGE_CODES,
  QUESTION_LIMIT,
  defaultMaxQuestions,
} from '../engine/catalog.js';
import * as orchestrator from '../engine/orchestrator.js';
import { getReport, requestEvaluation } from '../evaluation/evaluation.service.js';
import { getQuota, reserveInterviewSlot } from '../quota/quota.service.js';
import { MAX_ANSWER_CHARS } from '../voice/transcript.js';
import { hasConsent, resolveProctored } from '../proctoring/recording.service.js';

const optionalText = (max: number) => z.string().trim().max(max).optional().default('');

export const ConfigInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    interviewType: z.enum(INTERVIEW_TYPES),
    subject: z.string().trim().min(2).max(200),
    targetOrganization: optionalText(200),
    role: optionalText(200),
    difficulty: z.enum(DIFFICULTIES),
    language: z.enum(LANGUAGE_CODES),
    mode: z.enum(INTERVIEW_MODES).default('text'),
    durationMinutes: z.coerce
      .number()
      .int()
      .refine((d) => (DURATIONS as readonly number[]).includes(d), `Duration must be one of ${DURATIONS.join(', ')} minutes`),
    maxQuestions: z.coerce.number().int().min(QUESTION_LIMIT.min).max(QUESTION_LIMIT.max).optional(),
    background: optionalText(4000),
    proctored: z.boolean().optional(),
  })
  .strict()
  .transform((c) => ({ ...c, maxQuestions: c.maxQuestions ?? defaultMaxQuestions(c.durationMinutes) }));
export type ConfigInput = z.infer<typeof ConfigInputSchema>;

const CreateSessionSchema = z.union([
  z.object({ configId: z.string().refine(isObjectId, 'Invalid configId') }).strict(),
  z.object({ config: ConfigInputSchema }).strict(),
]);

const AnswerSchema = z.object({
  questionMessageId: z.string().refine(isObjectId, 'Invalid questionMessageId'),
  content: z.string().max(MAX_ANSWER_CHARS * 2).refine((s) => s.trim().length > 0, 'Answer must not be empty'),
  inputMode: z.enum(['text', 'voice']).default('text'),
});

const ListSchema = z.object({
  status: z.enum(SESSION_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

const CompleteSchema = z.object({ reason: z.string().trim().max(200).optional() }).default({});

function idempotencyKey(req: Request): string {
  const key = req.header('idempotency-key');
  if (!key) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
  if (!/^[\w-]{8,128}$/.test(key)) throw Errors.validation([{ path: 'Idempotency-Key', message: 'Invalid format' }]);
  return key;
}

/** Same format as idempotencyKey(), but optional (older clients may not send one). */
function optionalIdempotencyKey(req: Request): string | null {
  return req.header('idempotency-key') ? idempotencyKey(req) : null;
}

function sessionId(req: Request): string {
  const id = String(req.params.id);
  if (!isObjectId(id)) throw Errors.notFound('Interview session');
  return id;
}

export const interviewsRouter = Router();
interviewsRouter.use(requireAuth);

const turnLimiter = rateLimit({ name: 'answer', max: env.RATE_LIMIT_ANSWER_MAX, windowSeconds: env.RATE_LIMIT_WINDOW_SECONDS });

// ---------------------------------------------------------------------------------------------
// Options & setup
// ---------------------------------------------------------------------------------------------
interviewsRouter.get('/options', (_req, res) => {
  res.json({
    options: {
      types: INTERVIEW_TYPES.map((value) => {
        const info = INTERVIEW_TYPE_INFO[value];
        return {
          value,
          label: info.label,
          description: info.description,
          subjectLabel: info.subjectLabel,
          subjectPlaceholder: info.subjectPlaceholder,
          organizationLabel: info.organizationLabel,
          roleLabel: info.roleLabel,
        };
      }),
      difficulties: DIFFICULTIES.map((value) => ({ value, label: DIFFICULTY_INFO[value].label })),
      languages: LANGUAGES.map((l) => ({ value: l.code, label: l.label })),
      modes: [
        { value: 'voice', label: 'Voice' },
        { value: 'text', label: 'Text' },
      ],
      durations: DURATIONS,
      defaultMaxQuestions: DEFAULT_MAX_QUESTIONS,
      questionLimit: QUESTION_LIMIT,
    },
  });
});

interviewsRouter.post('/setup', async (req, res) => {
  const input = parse(ConfigInputSchema, req.body);
  const config = await InterviewConfig.create({ ...input, userId: auth(req).userId });
  res.status(201).json({ config: serializeConfig(config) });
});

interviewsRouter.get('/setup', async (req, res) => {
  const configs = await InterviewConfig.find({ userId: auth(req).userId }).sort({ createdAt: -1 }).limit(100);
  res.json({ configs: configs.map(serializeConfig) });
});

interviewsRouter.get('/setup/:id', async (req, res) => {
  if (!isObjectId(req.params.id)) throw Errors.notFound('Interview configuration');
  const config = await InterviewConfig.findOne({ _id: req.params.id, userId: auth(req).userId });
  if (!config) throw Errors.notFound('Interview configuration');
  res.json({ config: serializeConfig(config) });
});

interviewsRouter.delete('/setup/:id', async (req, res) => {
  if (!isObjectId(req.params.id)) throw Errors.notFound('Interview configuration');
  const result = await InterviewConfig.deleteOne({ _id: req.params.id, userId: auth(req).userId });
  if (result.deletedCount === 0) throw Errors.notFound('Interview configuration');
  res.status(204).end();
});

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------
/** Today's interview allowance for the caller (limit, used, remaining, reset time). */
interviewsRouter.get('/quota', async (req, res) => {
  const { userId, isGuest } = auth(req);
  res.json({ quota: await getQuota({ userId, isGuest, ip: req.ip }) });
});

/**
 * Creates an interview session, consuming one daily slot.
 * Send an Idempotency-Key header: a repeated request with the same key (double click, network
 * retry) returns the session it already created and does not consume another slot.
 */
interviewsRouter.post('/sessions', async (req, res) => {
  const { userId, isGuest } = auth(req);
  const key = optionalIdempotencyKey(req);
  const body = parse(CreateSessionSchema, req.body);
  const quotaCtx = { userId, isGuest, ip: req.ip };

  const replay = async () => {
    const existing = key ? await InterviewSession.findOne({ userId, createIdempotencyKey: key }) : null;
    if (!existing) return false;
    res.status(200).json({ session: serializeSession(existing), quota: await getQuota(quotaCtx), replayed: true });
    return true;
  };
  if (await replay()) return;

  // Resolve the configuration before taking a slot, so invalid requests never consume one.
  let config;
  let configId = null;
  if ('configId' in body) {
    const saved = await InterviewConfig.findOne({ _id: body.configId, userId });
    if (!saved) throw Errors.notFound('Interview configuration');
    configId = saved._id;
    config = configSnapshot(saved);
  } else {
    config = configSnapshot(body.config);
  }
  // PROCTORING_MODE decides (off: never, required: always, optional: as the setup asked).
  config = { ...config, proctored: resolveProctored(config.proctored) };

  let release: () => Promise<void>;
  try {
    release = await reserveInterviewSlot(quotaCtx);
  } catch (err) {
    // A concurrent request with the same key may have just created the session.
    if (await replay()) return;
    if (err instanceof AppError && err.code === 'QUOTA_EXCEEDED') {
      const retryAfter = (err.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
      if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
    }
    throw err;
  }

  let session;
  try {
    session = await InterviewSession.create({
      userId,
      configId,
      config,
      maxQuestions: config.maxQuestions,
      durationMinutes: config.durationMinutes,
      createIdempotencyKey: key,
    });
  } catch (err) {
    await release();
    // Same key raced past the first check: hand back the session the other request created.
    if ((err as { code?: number }).code === 11000 && (await replay())) return;
    throw err;
  }
  res.status(201).json({ session: serializeSession(session), quota: await getQuota(quotaCtx) });
});

interviewsRouter.get('/sessions', async (req, res) => {
  const { userId } = auth(req);
  const q = parse(ListSchema, req.query);
  const filter = { userId, ...(q.status ? { status: q.status } : {}) };
  const [items, total] = await Promise.all([
    InterviewSession.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit),
    InterviewSession.countDocuments(filter),
  ]);
  res.json({ items: items.map(serializeSession), total, page: q.page, limit: q.limit });
});

interviewsRouter.get('/sessions/:id', async (req, res) => {
  res.json(await orchestrator.getSessionState(auth(req).userId, sessionId(req)));
});

interviewsRouter.post('/sessions/:id/start', turnLimiter, async (req, res) => {
  // A proctored interview starts only after the candidate consented to monitoring and recording.
  const owned = await orchestrator.loadOwnedSession(auth(req).userId, sessionId(req));
  if (owned.config.proctored && owned.status === 'created' && !(await hasConsent(owned._id))) {
    throw new AppError(409, 'PROCTORING_CONSENT_REQUIRED', 'Consent to webcam monitoring and recording is required before this interview starts');
  }
  res.json(await orchestrator.startInterview(auth(req).userId, sessionId(req), idempotencyKey(req)));
});

interviewsRouter.post('/sessions/:id/answer', turnLimiter, async (req, res) => {
  const key = idempotencyKey(req);
  const body = parse(AnswerSchema, req.body);
  res.json(await orchestrator.submitAnswer(auth(req).userId, sessionId(req), body, key));
});

interviewsRouter.post('/sessions/:id/retry', turnLimiter, async (req, res) => {
  res.json(await orchestrator.retryPendingTurn(auth(req).userId, sessionId(req)));
});

interviewsRouter.post('/sessions/:id/complete', async (req, res) => {
  const body = parse(CompleteSchema, req.body ?? {});
  res.json(await orchestrator.completeInterview(auth(req).userId, sessionId(req), body.reason));
});

interviewsRouter.post('/sessions/:id/evaluate', async (req, res) => {
  const session = await orchestrator.loadOwnedSession(auth(req).userId, sessionId(req));
  const updated = await requestEvaluation(session);
  res.status(202).json({ session: serializeSession(updated) });
});

interviewsRouter.get('/sessions/:id/report', async (req, res) => {
  const session = await orchestrator.loadOwnedSession(auth(req).userId, sessionId(req));
  const result = await getReport(session);
  if (result.status === 'completed') return res.json({ report: result.report });
  res.status(202).json({ status: result.status });
});
