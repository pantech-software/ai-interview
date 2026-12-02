import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/live/**', 'node_modules/**'],
    globalSetup: ['./tests/globalSetup.ts'],
    setupFiles: ['./tests/setup.ts'],
    testTimeout: 30000,
    hookTimeout: 180000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      LLM_TIMEOUT_MS: '400',
      LLM_MAX_RETRIES: '2',
      TURN_LOCK_TTL_MS: '5000',
      TURN_DEADLINE_MS: '20000',
      RATE_LIMIT_MAX: '100000',
      RATE_LIMIT_ANSWER_MAX: '100000',
      RATE_LIMIT_AUTH_MAX: '100000',
      // Tests must never reach real providers or depend on a developer's .env secrets.
      OPENROUTER_API_KEY: '',
      ELEVENLABS_API_KEY: '',
      ELEVENLABS_VOICE_ID: '',
    },
  },
});
