import { defineConfig } from 'vitest/config';

/** Opt-in tests against the real OpenRouter API. Requires OPENROUTER_API_KEY in .env. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/live/**/*.test.ts'],
    globalSetup: ['./tests/globalSetup.ts'],
    setupFiles: ['./tests/setup.ts'],
    testTimeout: 600000,
    hookTimeout: 180000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      LIVE_LLM: '1',
      LLM_TIMEOUT_MS: '60000',
      RATE_LIMIT_MAX: '100000',
      RATE_LIMIT_ANSWER_MAX: '100000',
    },
  },
});
