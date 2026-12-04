import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { errorHandler, notFoundHandler, rateLimit, requestId } from './middleware/index.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { imagesRouter } from './modules/images/images.routes.js';
import { interviewsRouter } from './modules/interviews/interviews.routes.js';
import { isProctoringUploadPath, proctoringRouter } from './modules/proctoring/proctoring.routes.js';
import { adminRouter, reviewRouter } from './modules/proctoring/review.routes.js';
import { usageRouter, usersRouter } from './modules/users/users.routes.js';
import { voiceRouter } from './modules/voice/voice.routes.js';

export function corsOrigins() {
  return env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      autoLogging: { ignore: (req) => req.url === '/health' },
    }),
  );
  app.use(helmet());
  app.use(cors({ origin: corsOrigins(), credentials: true, exposedHeaders: ['x-request-id', 'Retry-After'] }));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    const db = mongoose.connection.readyState === 1;
    res.status(db ? 200 : 503).json({ status: db ? 'ok' : 'degraded', db });
  });

  const api = express.Router();
  // Recording chunk / snapshot uploads and media range requests have their own, higher limits.
  api.use(rateLimit({ name: 'api', max: env.RATE_LIMIT_MAX, windowSeconds: env.RATE_LIMIT_WINDOW_SECONDS, skip: (req) => isProctoringUploadPath(req.path) }));
  api.use('/auth', authRouter);
  api.use('/users', usersRouter);
  api.use('/interviews', interviewsRouter);
  api.use('/voice', voiceRouter);
  api.use('/images', imagesRouter);
  api.use('/usage', usageRouter);
  api.use('/proctoring', proctoringRouter);
  api.use('/review', reviewRouter);
  api.use('/admin', adminRouter);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
