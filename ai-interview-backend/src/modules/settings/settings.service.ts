import { SystemSetting } from '../../models/SystemSetting.js';

/** Known runtime settings with their defaults. Stored overrides live in `system_settings`. */
export const SETTING_DEFAULTS = {
  /** Generate final evaluations for interviews that were ended early. */
  'evaluation.allowIncomplete': false,
  /** Minimum answered questions before a partial evaluation is allowed. */
  'evaluation.minAnsweredForPartial': 2,
  /** Follow-up questions allowed per topic before the policy forces a topic change. */
  'interview.maxFollowUpsPerTopic': 2,
  // Daily interview limits are environment variables (GUEST_/USER_DAILY_INTERVIEW_LIMIT), not
  // runtime settings: see modules/quota/quota.service.ts.
} as const;

export type SettingKey = keyof typeof SETTING_DEFAULTS;
type SettingValue<K extends SettingKey> = (typeof SETTING_DEFAULTS)[K] extends boolean
  ? boolean
  : (typeof SETTING_DEFAULTS)[K] extends number
    ? number
    : string;

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { value: unknown; at: number }>();

export async function getSetting<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as SettingValue<K>;
  const doc = await SystemSetting.findOne({ key }).lean();
  const fallback = SETTING_DEFAULTS[key];
  const value = doc && typeof doc.value === typeof fallback ? doc.value : fallback;
  cache.set(key, { value, at: Date.now() });
  return value as SettingValue<K>;
}

export async function setSetting<K extends SettingKey>(key: K, value: SettingValue<K>, description = '') {
  await SystemSetting.updateOne({ key }, { $set: { value, description } }, { upsert: true });
  cache.delete(key);
}

export function clearSettingsCache() {
  cache.clear();
}
