import { createServer } from 'node:http';
import { createApp, corsOrigins } from './app.js';
import { env } from './config/env.js';
import { connectDB, disconnectDB } from './lib/db.js';
import { initKV, kv } from './lib/kv.js';
import { logger } from './lib/logger.js';
import { resumeInterruptedEvaluations, waitForEvaluations } from './modules/evaluation/evaluation.service.js';
import { initSocket } from './realtime/socket.js';
import { startSweeper, waitForFinalizers } from './modules/proctoring/recording.service.js';

async function main() {
  initKV(env.REDIS_URL);
  await connectDB(env.MONGODB_URI);

  const app = createApp();
  const httpServer = createServer(app);
  const realtime = initSocket(httpServer, { corsOrigins: corsOrigins(), redisUrl: env.REDIS_URL });

  httpServer.listen(env.PORT, () => {
    logger.info({ port: env.PORT, llm: 'openrouter', model: env.OPENROUTER_MODEL, tts: env.ELEVENLABS_API_KEY && env.ELEVENLABS_VOICE_ID ? `elevenlabs ${env.ELEVENLABS_MODEL_ID} (${env.ELEVENLABS_VOICE_ID})` : 'not configured', images: env.IMAGE_GENERATION_ENABLED ? env.OPENROUTER_IMAGE_MODEL : 'disabled' }, 'API listening');
  });
  await resumeInterruptedEvaluations();
  const stopSweeper = startSweeper();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    httpServer.close();
    stopSweeper();
    await realtime.close();
    await Promise.race([Promise.all([waitForEvaluations(), waitForFinalizers()]), new Promise((r) => setTimeout(r, 15000))]);
    await disconnectDB();
    await kv().close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
