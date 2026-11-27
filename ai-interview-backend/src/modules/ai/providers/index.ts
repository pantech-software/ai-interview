import { env } from '../../../config/env.js';
import { OpenRouterProvider } from './openrouter.js';
import type { LLMProvider } from './types.js';

let provider: LLMProvider | null = null;

/** OpenRouter is the only runtime LLM provider. There is no fallback provider. */
export function createLLMProvider(): LLMProvider {
  return new OpenRouterProvider({
    apiKey: env.OPENROUTER_API_KEY,
    baseUrl: env.OPENROUTER_BASE_URL,
    appUrl: env.OPENROUTER_SITE_URL,
    appName: env.OPENROUTER_APP_NAME,
  });
}

export function getLLMProvider(): LLMProvider {
  provider ??= createLLMProvider();
  return provider;
}

/** Test seam: the test suite installs scripted providers. Never called by application code. */
export function setLLMProvider(p: LLMProvider | null) {
  provider = p;
}
