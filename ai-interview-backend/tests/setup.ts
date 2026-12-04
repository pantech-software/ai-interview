import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, inject } from 'vitest';
import { MemoryKV, setKV } from '../src/lib/kv.js';
import { setLLMProvider } from '../src/modules/ai/providers/index.js';
import { waitForEvaluations } from '../src/modules/evaluation/evaluation.service.js';
import { clearSettingsCache } from '../src/modules/settings/settings.service.js';
import { clearSpeechCache } from '../src/modules/voice/voice.service.js';
import { setTTSProvider } from '../src/modules/voice/tts.js';
import { setImageGenerator } from '../src/modules/images/images.service.js';
import { waitForFinalizers } from '../src/modules/proctoring/recording.service.js';

beforeAll(async () => {
  const base = inject('mongoUri');
  const dbName = `test_${Math.random().toString(36).slice(2, 10)}`;
  const url = new URL(base);
  url.pathname = `/${dbName}`;
  await mongoose.connect(url.toString());
  await Promise.all(Object.values(mongoose.models).map((m) => m.createCollection().then(() => m.syncIndexes())));
  setKV(new MemoryKV());
});

afterEach(async () => {
  await waitForEvaluations();
  await waitForFinalizers();
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  setLLMProvider(null);
  setTTSProvider(undefined);
  setImageGenerator(null);
  clearSettingsCache();
  clearSpeechCache();
  setKV(new MemoryKV());
});

afterAll(async () => {
  await mongoose.connection.dropDatabase().catch(() => undefined);
  await mongoose.disconnect();
});
