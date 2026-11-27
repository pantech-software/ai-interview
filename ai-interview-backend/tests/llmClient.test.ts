import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../src/lib/errors.js';
import { extractJson, generateStructured } from '../src/modules/ai/llmClient.js';
import { ScriptedProvider } from './scripted.js';
import { setLLMProvider } from '../src/modules/ai/providers/index.js';
import { ProviderError } from '../src/modules/ai/providers/types.js';
import { UsageLog } from '../src/models/UsageLog.js';

const Schema = z.object({ answer: z.string().min(1) });
const call = (extra: Partial<Parameters<typeof generateStructured<z.infer<typeof Schema>>>[0]> = {}) =>
  generateStructured({ operation: 'test', schema: Schema, system: 'sys', user: 'usr', ...extra });

describe('LLM client', () => {
  it('extracts JSON from fenced or chatty output', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! {"a":2} hope that helps')).toEqual({ a: 2 });
    expect(() => extractJson('no json here')).toThrow();
  });

  it('retries transient provider failures, then succeeds', async () => {
    const p = new ScriptedProvider((_r, _c, i) => {
      if (i < 2) throw new ProviderError('upstream 503', 'server', 503);
      return { answer: 'ok' };
    });
    setLLMProvider(p);
    const res = await call();
    expect(res.data.answer).toBe('ok');
    expect(res.attempts).toBe(3);
    const log = await UsageLog.findOne({ operation: 'test' });
    expect(log).toMatchObject({ success: true, attempts: 3, kind: 'llm' });
  });

  it('times out slow provider calls and retries them', async () => {
    let n = 0;
    const p = new ScriptedProvider(async (req) => {
      n++;
      if (n === 1) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          req.signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new ProviderError('timed out', 'timeout'));
          });
        });
      }
      return { answer: 'after timeout' };
    });
    setLLMProvider(p);
    const res = await call();
    expect(res.data.answer).toBe('after timeout');
    expect(n).toBe(2);
  });

  it('does not retry non-retryable errors and raises a retryable 502 AppError', async () => {
    const p = new ScriptedProvider(() => {
      throw new ProviderError('bad key', 'auth', 401);
    });
    setLLMProvider(p);
    const err = await call().catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.status).toBe(502);
    expect(err.code).toBe('AI_PROVIDER_ERROR');
    expect(err.retryable).toBe(true);
    expect(p.calls).toHaveLength(1);
    expect(await UsageLog.findOne({ operation: 'test' })).toMatchObject({ success: false, errorCode: 'PROVIDER_AUTH' });
  });

  it('gives up after max transport retries', async () => {
    const p = new ScriptedProvider(() => {
      throw new ProviderError('rate limited', 'rate_limited', 429);
    });
    setLLMProvider(p);
    await expect(call()).rejects.toMatchObject({ code: 'AI_PROVIDER_ERROR' });
    expect(p.calls).toHaveLength(3); // 1 + LLM_MAX_RETRIES(2)
  });

  it('repairs schema-invalid output by re-prompting with the validation error', async () => {
    const p = new ScriptedProvider((_r, _c, i) => (i === 0 ? '{"answer": ""}' : { answer: 'fixed' }));
    setLLMProvider(p);
    const res = await call();
    expect(res.data.answer).toBe('fixed');
    const repairMsg = p.calls[1]!.messages.at(-1)!;
    expect(repairMsg.role).toBe('user');
    expect(repairMsg.content).toMatch(/rejected/);
  });

  it('applies semantic validation and fails with AI_OUTPUT_INVALID when it cannot be repaired', async () => {
    const p = new ScriptedProvider(() => ({ answer: 'same' }));
    setLLMProvider(p);
    await expect(call({ validate: () => 'always wrong', repairAttempts: 1 })).rejects.toMatchObject({
      code: 'AI_OUTPUT_INVALID',
      retryable: true,
    });
    expect(p.calls).toHaveLength(2);
  });

  it('includes the JSON schema in the system prompt', async () => {
    const p = new ScriptedProvider(() => ({ answer: 'x' }));
    setLLMProvider(p);
    await call();
    expect(p.calls[0]!.messages[0]!.content).toContain('"answer"');
  });
});
