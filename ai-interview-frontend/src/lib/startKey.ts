/**
 * Stable Idempotency-Key for POST /interviews/sessions/:id/start.
 *
 * Persisted per session in sessionStorage so remounts, React StrictMode double effects and
 * page reloads reuse the same key. The backend is idempotent as well, so a repeated start
 * never creates a second greeting.
 */
export interface KeyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PREFIX = "ai-interview:start-key:";

function defaultStorage(): KeyStorage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

const memory = new Map<string, string>();
const memoryStorage: KeyStorage = {
  getItem: (k) => memory.get(k) ?? null,
  setItem: (k, v) => void memory.set(k, v),
  removeItem: (k) => void memory.delete(k),
};

export function getStartKey(
  sessionId: string,
  createKey: () => string,
  storage: KeyStorage | null = defaultStorage(),
): string {
  const s = storage ?? memoryStorage;
  const name = PREFIX + sessionId;
  try {
    const existing = s.getItem(name);
    if (existing) return existing;
    const key = createKey();
    s.setItem(name, key);
    return key;
  } catch {
    const existing = memoryStorage.getItem(name);
    if (existing) return existing;
    const key = createKey();
    memoryStorage.setItem(name, key);
    return key;
  }
}

export function clearStartKey(sessionId: string, storage: KeyStorage | null = defaultStorage()): void {
  try {
    (storage ?? memoryStorage).removeItem(PREFIX + sessionId);
  } catch {
    /* ignore */
  }
  memoryStorage.removeItem(PREFIX + sessionId);
}
