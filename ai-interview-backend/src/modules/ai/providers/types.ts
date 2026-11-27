export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  /** Logical operation name (plan, opening, analyze, turn, closing, evaluate). */
  operation: string;
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Ask the provider for a JSON object response. */
  json?: boolean;
  /** OpenRouter unified reasoning effort; omitted when undefined (model default). */
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  signal: AbortSignal;
}

export interface ChatResponse {
  content: string;
  model: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number; reasoningTokens?: number };
}

export type ProviderErrorKind =
  | 'timeout'
  | 'rate_limited'
  | 'server'
  | 'network'
  | 'auth'
  | 'bad_request'
  | 'bad_response'
  | 'not_configured';

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(['timeout', 'rate_limited', 'server', 'network', 'bad_response']);

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly kind: ProviderErrorKind,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
  get retryable() {
    return RETRYABLE.has(this.kind);
  }
}

/** Any chat-completion backend. The interview engine depends only on this interface. */
export interface LLMProvider {
  readonly name: string;
  chat(req: ChatRequest): Promise<ChatResponse>;
}
