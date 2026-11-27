import { Types } from 'mongoose';
import { logger } from '../../lib/logger.js';
import { UsageLog } from '../../models/UsageLog.js';

export interface UsageEntry {
  userId?: string | null;
  sessionId?: string | null;
  kind: 'llm' | 'tts' | 'stt' | 'image';
  provider: string;
  model?: string | null;
  operation: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  characters?: number;
  latencyMs: number;
  attempts?: number;
  success: boolean;
  errorCode?: string | null;
}

/** Records a usage entry. Never throws: usage tracking must not break the interview. */
export async function recordUsage(entry: UsageEntry): Promise<void> {
  try {
    await UsageLog.create({
      ...entry,
      userId: entry.userId ? new Types.ObjectId(entry.userId) : null,
      sessionId: entry.sessionId ? new Types.ObjectId(entry.sessionId) : null,
    });
  } catch (err) {
    logger.error({ err, operation: entry.operation }, 'failed to record usage');
  }
}

export async function usageSummary(userId: string) {
  const uid = new Types.ObjectId(userId);
  const byOperation = await UsageLog.aggregate<{
    _id: { kind: string; operation: string };
    calls: number;
    failures: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    characters: number;
    avgLatencyMs: number;
  }>([
    { $match: { userId: uid } },
    {
      $group: {
        _id: { kind: '$kind', operation: '$operation' },
        calls: { $sum: 1 },
        failures: { $sum: { $cond: ['$success', 0, 1] } },
        promptTokens: { $sum: '$promptTokens' },
        completionTokens: { $sum: '$completionTokens' },
        totalTokens: { $sum: '$totalTokens' },
        characters: { $sum: '$characters' },
        avgLatencyMs: { $avg: '$latencyMs' },
      },
    },
    { $sort: { '_id.kind': 1, '_id.operation': 1 } },
  ]);
  const totals = byOperation.reduce(
    (acc, r) => ({
      calls: acc.calls + r.calls,
      failures: acc.failures + r.failures,
      promptTokens: acc.promptTokens + r.promptTokens,
      completionTokens: acc.completionTokens + r.completionTokens,
      totalTokens: acc.totalTokens + r.totalTokens,
      ttsCharacters: acc.ttsCharacters + (r._id.kind === 'tts' ? r.characters : 0),
      images: acc.images + (r._id.kind === 'image' ? r.calls - r.failures : 0),
    }),
    { calls: 0, failures: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, ttsCharacters: 0, images: 0 },
  );
  return {
    totals,
    byOperation: byOperation.map((r) => ({
      kind: r._id.kind,
      operation: r._id.operation,
      calls: r.calls,
      failures: r.failures,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      totalTokens: r.totalTokens,
      characters: r.characters,
      avgLatencyMs: Math.round(r.avgLatencyMs ?? 0),
    })),
  };
}
