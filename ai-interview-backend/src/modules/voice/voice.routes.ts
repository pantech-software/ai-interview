import express, { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { isObjectId } from '../../lib/util.js';
import { auth, parse, rateLimit, requireAuth } from '../../middleware/index.js';
import { recordUsage } from '../usage/usage.service.js';
import { getSTTProvider } from './stt.js';
import { speechForMessage, testVoice, voiceStatus } from './voice.service.js';

const TtsSchema = z.object({
  sessionId: z.string().refine(isObjectId, 'Invalid sessionId'),
  messageId: z.string().refine(isObjectId, 'Invalid messageId'),
});

export const voiceRouter = Router();
voiceRouter.use(requireAuth);

const ttsLimiter = rateLimit({ name: 'tts', max: env.RATE_LIMIT_ANSWER_MAX * 2, windowSeconds: env.RATE_LIMIT_WINDOW_SECONDS });

voiceRouter.get('/status', async (req, res) => {
  const tts = await voiceStatus();
  const stt = getSTTProvider();
  res.json({ tts, stt: { provider: stt?.name ?? 'browser', serverAvailable: !!stt } });
});

/** Speech for a stored interviewer message. Clients send ids, never text. */
voiceRouter.post('/tts', ttsLimiter, async (req, res) => {
  const body = parse(TtsSchema, req.body);
  const audio = await speechForMessage(auth(req).userId, body.sessionId, body.messageId);
  res.setHeader('Content-Type', audio.contentType);
  res.setHeader('Content-Length', String(audio.audio.length));
  res.setHeader('Cache-Control', 'private, max-age=3600');
  // Measured TTS latency, visible in browser devtools (Server-Timing) and to API clients.
  res.setHeader('X-TTS-Latency-Ms', String(audio.latencyMs));
  res.setHeader('X-TTS-Cache', audio.cached ? 'hit' : 'miss');
  res.setHeader('Server-Timing', `tts;dur=${audio.latencyMs};desc="${audio.cached ? 'cache' : 'elevenlabs'}"`);
  res.end(audio.audio);
});

/**
 * Voice test: checks the ElevenLabs key, voice and model, and makes one real synthesis request
 * with fixed server-side text. Returns diagnostics plus the audio (base64) for the browser to
 * play. Always 200: the result says what failed. The API key is never part of the response.
 */
const voiceTestLimiter = rateLimit({ name: 'voice-test', max: 5, windowSeconds: env.RATE_LIMIT_WINDOW_SECONDS });
voiceRouter.post('/test', voiceTestLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await testVoice(auth(req).userId));
});

voiceRouter.post(
  '/transcribe',
  ttsLimiter,
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '10mb' }),
  async (req, res) => {
    const provider = getSTTProvider();
    if (!provider) {
      throw new AppError(
        501,
        'STT_NOT_CONFIGURED',
        'Server-side speech recognition is not configured. The browser Web Speech API is used for voice answers.',
      );
    }
    const audio = req.body as Buffer;
    if (!Buffer.isBuffer(audio) || audio.length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Send audio as the raw request body (audio/*)');
    }
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.TTS_TIMEOUT_MS * 2);
    try {
      const result = await provider.transcribe(audio, {
        contentType: req.header('content-type') ?? 'application/octet-stream',
        language: typeof req.query.language === 'string' ? req.query.language : undefined,
        signal: controller.signal,
      });
      await recordUsage({ userId: auth(req).userId, kind: 'stt', provider: provider.name, operation: 'transcribe', latencyMs: Date.now() - started, attempts: 1, success: true });
      res.json({ text: result.text, language: result.language ?? null });
    } catch (err) {
      await recordUsage({ userId: auth(req).userId, kind: 'stt', provider: provider.name, operation: 'transcribe', latencyMs: Date.now() - started, attempts: 1, success: false, errorCode: 'STT_FAILED' });
      throw new AppError(502, 'STT_FAILED', `Transcription failed: ${(err as Error).message}`, undefined, true);
    } finally {
      clearTimeout(timer);
    }
  },
);
