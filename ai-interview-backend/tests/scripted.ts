/**
 * Scripted LLM provider for tests only: each test supplies a handler per call, giving full
 * control over outputs and failures (timeouts, 5xx, malformed JSON, repeated questions, ...).
 * It lives in the test suite so application code can never reach it.
 */
import { CONTEXT_MARKER } from '../src/modules/engine/prompts.js';
import type { ChatRequest, ChatResponse, LLMProvider } from '../src/modules/ai/providers/types.js';

export function readContext(req: ChatRequest): any {
  const user =
    [...req.messages].reverse().find((m) => m.role === 'user' && m.content.includes(CONTEXT_MARKER)) ??
    req.messages.find((m) => m.content.includes(CONTEXT_MARKER));
  if (!user) return {};
  const idx = user.content.indexOf(CONTEXT_MARKER);
  try {
    return JSON.parse(user.content.slice(idx + CONTEXT_MARKER.length).trim());
  } catch {
    return {};
  }
}

export type ScriptHandler = (req: ChatRequest, ctx: any, callIndex: number) => unknown | Promise<unknown>;

export class ScriptedProvider implements LLMProvider {
  readonly name = 'scripted';
  readonly calls: { operation: string; model: string; ctx: any; messages: ChatRequest['messages']; output?: string }[] = [];
  constructor(private handler: ScriptHandler) {}

  setHandler(handler: ScriptHandler) {
    this.handler = handler;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const ctx = readContext(req);
    const record: (typeof this.calls)[number] = { operation: req.operation, model: req.model, ctx, messages: [...req.messages] };
    this.calls.push(record);
    const out = await this.handler(req, ctx, this.calls.length - 1);
    record.output = typeof out === 'string' ? out : JSON.stringify(out);
    return {
      content: record.output,
      model: req.model,
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
    };
  }
}
