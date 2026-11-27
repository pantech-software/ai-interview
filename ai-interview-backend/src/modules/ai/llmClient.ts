import { z, type ZodType } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { sleep } from '../../lib/util.js';
import { recordUsage } from '../usage/usage.service.js';
import { getLLMProvider } from './providers/index.js';
import { ProviderError, type ChatMessage } from './providers/types.js';

export interface StructuredRequest<T> {
  operation: string;
  schema: ZodType<T>;
  system: string;
  user: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** Extra semantic validation; return an error message to trigger a repair attempt. */
  validate?: (data: T) => string | null;
  /** Number of repair attempts after invalid output (default 1). */
  repairAttempts?: number;
  /** Absolute deadline (epoch ms) after which no new attempts start. */
  deadline?: number;
  /**
   * 'live' (default): candidate is waiting, uses LLM_REASONING_EFFORT.
   * 'evaluation': final report, uses LLM_EVALUATION_REASONING_EFFORT.
   */
  latencyClass?: 'live' | 'evaluation';
  context?: { userId?: string; sessionId?: string };
}

export interface StructuredResult<T> {
  data: T;
  model: string;
  latencyMs: number;
  attempts: number;
  usage: { promptTokens: number; completionTokens: number; reasoningTokens: number };
}

function reasoningEffortFor(latencyClass: 'live' | 'evaluation' | undefined) {
  const effort = latencyClass === 'evaluation' ? env.LLM_EVALUATION_REASONING_EFFORT : env.LLM_REASONING_EFFORT;
  return effort === 'default' ? undefined : effort;
}

/** Extracts a JSON object from a completion, tolerating code fences and surrounding prose. */
export function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error('Response did not contain a JSON object');
  }
}

/** Clear, candidate-safe explanation of a provider failure. Never includes secrets. */
export function providerErrorMessage(kind: string | undefined, model: string) {
  switch (kind) {
    case 'not_configured':
      return 'The AI interviewer is not configured: OPENROUTER_API_KEY is missing on the server. Your interview progress is saved.';
    case 'auth':
      return 'The AI service rejected the server credentials (check OPENROUTER_API_KEY). Your interview progress is saved.';
    case 'bad_request':
      return `The AI service rejected the request for model "${model}". Your interview progress is saved; please retry.`;
    case 'rate_limited':
      return 'The AI service is rate limited right now. Your interview progress is saved; please retry in a moment.';
    case 'timeout':
      return 'The AI service took too long to respond. Your interview progress is saved; please retry.';
    default:
      return 'The AI service is temporarily unavailable. Your interview progress is saved; please retry.';
  }
}

function backoffMs(attempt: number) {
  const base = 400 * 2 ** attempt;
  return base + Math.floor(Math.random() * base * 0.5);
}

/**
 * Calls the configured LLM and returns schema-validated JSON.
 * - transport failures (timeout, 429, 5xx, network): retried up to LLM_MAX_RETRIES with backoff
 * - invalid JSON / schema / semantic validation failure: repaired by re-prompting with the error
 * - always records one usage log entry per logical call
 */
export async function generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
  const provider = getLLMProvider();
  const model = req.model || env.OPENROUTER_MODEL;
  const started = Date.now();
  const jsonSchema = JSON.stringify(z.toJSONSchema(req.schema, { io: 'input', unrepresentable: 'any' }));
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: `${req.system}\n\nRespond with a single JSON object only (no markdown, no commentary) that conforms to this JSON Schema:\n${jsonSchema}`,
    },
    { role: 'user', content: req.user },
  ];

  let attempts = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  const reasoningEffort = reasoningEffortFor(req.latencyClass);
  let usedModel = model;
  let lastError: { code: string; message: string; kind?: string } = { code: 'UNKNOWN', message: 'no attempt made' };
  const maxRepairs = req.repairAttempts ?? 1;

  const finish = async (success: boolean, errorCode: string | null) => {
    // One line per logical call: the measured model latency and token usage (incl. hidden reasoning).
    logger.info(
      {
        operation: req.operation,
        model: usedModel,
        latencyMs: Date.now() - started,
        attempts,
        promptTokens,
        completionTokens,
        reasoningTokens,
        reasoningEffort: reasoningEffort ?? 'default',
        success,
        errorCode,
      },
      'llm call',
    );
    await recordUsage({
      userId: req.context?.userId,
      sessionId: req.context?.sessionId,
      kind: 'llm',
      provider: provider.name,
      model: usedModel,
      operation: req.operation,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      latencyMs: Date.now() - started,
      attempts,
      success,
      errorCode,
    });
  };

  for (let repair = 0; repair <= maxRepairs; repair++) {
    // --- transport loop ---
    let content: string | null = null;
    for (let transport = 0; transport <= env.LLM_MAX_RETRIES; transport++) {
      if (req.deadline && Date.now() >= req.deadline) {
        lastError = { code: 'DEADLINE_EXCEEDED', message: 'AI processing deadline exceeded' };
        break;
      }
      attempts++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), env.LLM_TIMEOUT_MS);
      try {
        const res = await provider.chat({
          operation: req.operation,
          model,
          messages,
          temperature: req.temperature,
          maxTokens: req.maxTokens,
          json: true,
          reasoningEffort,
          signal: controller.signal,
        });
        promptTokens += res.usage?.promptTokens ?? 0;
        completionTokens += res.usage?.completionTokens ?? 0;
        reasoningTokens += res.usage?.reasoningTokens ?? 0;
        usedModel = res.model;
        content = res.content;
        break;
      } catch (err) {
        const pe =
          err instanceof ProviderError
            ? err
            : controller.signal.aborted
              ? new ProviderError('LLM request timed out', 'timeout')
              : new ProviderError((err as Error).message, 'network');
        lastError = { code: `PROVIDER_${pe.kind.toUpperCase()}`, message: pe.message, kind: pe.kind };
        logger.warn({ operation: req.operation, attempt: attempts, kind: pe.kind }, 'LLM call failed');
        if (!pe.retryable || transport === env.LLM_MAX_RETRIES) break;
        await sleep(backoffMs(transport));
      } finally {
        clearTimeout(timer);
      }
    }

    if (content === null) {
      await finish(false, lastError.code);
      throw new AppError(502, 'AI_PROVIDER_ERROR', providerErrorMessage(lastError.kind, model), {
        operation: req.operation,
        cause: lastError.code,
        model,
      }, true);
    }

    // --- validation ---
    let problem: string;
    try {
      const parsed = req.schema.safeParse(extractJson(content));
      if (parsed.success) {
        const semantic = req.validate?.(parsed.data) ?? null;
        if (!semantic) {
          await finish(true, null);
          return {
            data: parsed.data,
            model: usedModel,
            latencyMs: Date.now() - started,
            attempts,
            usage: { promptTokens, completionTokens, reasoningTokens },
          };
        }
        problem = semantic;
      } else {
        problem = parsed.error.issues
          .slice(0, 8)
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ');
      }
    } catch (err) {
      problem = (err as Error).message;
    }

    lastError = { code: 'INVALID_OUTPUT', message: problem };
    logger.warn({ operation: req.operation, problem, repair }, 'LLM output failed validation');
    messages.push(
      { role: 'assistant', content },
      {
        role: 'user',
        content: `Your previous response was rejected: ${problem}\nReturn a corrected JSON object only, following every rule above.`,
      },
    );
  }

  await finish(false, lastError.code);
  throw new AppError(502, 'AI_OUTPUT_INVALID', 'The AI produced an invalid response. Please retry.', {
    operation: req.operation,
    problem: lastError.message,
  }, true);
}
