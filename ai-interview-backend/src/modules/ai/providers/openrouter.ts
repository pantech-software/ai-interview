import { ProviderError, type ChatRequest, type ChatResponse, type LLMProvider } from './types.js';

interface OpenRouterOptions {
  apiKey: string | undefined;
  baseUrl: string;
  appUrl: string;
  appName?: string;
}

/** OpenRouter chat-completions provider (OpenAI-compatible API). Works with Gemini and other models. */
export class OpenRouterProvider implements LLMProvider {
  readonly name = 'openrouter';
  constructor(private readonly opts: OpenRouterOptions) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (!this.opts.apiKey) throw new ProviderError('OPENROUTER_API_KEY is not configured', 'not_configured');

    let res: Response;
    try {
      res = await fetch(`${this.opts.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: req.signal,
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': this.opts.appUrl,
          'X-Title': this.opts.appName ?? 'AI Interview Platform',
        },
        body: JSON.stringify({
          model: req.model,
          messages: req.messages,
          temperature: req.temperature ?? 0.4,
          max_tokens: req.maxTokens ?? 2048,
          ...(req.json ? { response_format: { type: 'json_object' } } : {}),
          ...(req.reasoningEffort ? { reasoning: { effort: req.reasoningEffort } } : {}),
        }),
      });
    } catch (err) {
      if (req.signal.aborted) throw new ProviderError('LLM request timed out', 'timeout');
      throw new ProviderError(`Network error contacting OpenRouter: ${(err as Error).message}`, 'network');
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const snippet = text.slice(0, 300);
      if (res.status === 401 || res.status === 403) throw new ProviderError(`OpenRouter auth failed: ${snippet}`, 'auth', res.status);
      if (res.status === 429) throw new ProviderError('OpenRouter rate limit', 'rate_limited', 429);
      if (res.status === 408) throw new ProviderError('OpenRouter timeout', 'timeout', 408);
      if (res.status >= 500) throw new ProviderError(`OpenRouter server error ${res.status}`, 'server', res.status);
      throw new ProviderError(`OpenRouter rejected request (${res.status}): ${snippet}`, 'bad_request', res.status);
    }

    let body: {
      model?: string;
      choices?: { message?: { content?: string | null } }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
      error?: { message?: string; code?: number };
    };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new ProviderError('OpenRouter returned a non-JSON body', 'bad_response');
    }
    // OpenRouter may return 200 with an embedded upstream error.
    if (body.error) {
      const code = body.error.code ?? 500;
      throw new ProviderError(
        `OpenRouter upstream error: ${body.error.message ?? 'unknown'}`,
        code === 429 ? 'rate_limited' : code >= 500 ? 'server' : 'bad_request',
        code,
      );
    }
    const content = body.choices?.[0]?.message?.content;
    if (!content || !content.trim()) throw new ProviderError('OpenRouter returned an empty completion', 'bad_response');

    return {
      content,
      model: body.model ?? req.model,
      usage: body.usage
        ? {
            promptTokens: body.usage.prompt_tokens ?? 0,
            completionTokens: body.usage.completion_tokens ?? 0,
            totalTokens: body.usage.total_tokens ?? 0,
            reasoningTokens: body.usage.completion_tokens_details?.reasoning_tokens,
          }
        : undefined,
    };
  }
}
