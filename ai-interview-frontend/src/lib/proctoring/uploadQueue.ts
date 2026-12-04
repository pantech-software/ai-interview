/**
 * Crash-safe upload queue for recording chunks, segment completion, alerts and snapshots.
 *
 * Every job is written to IndexedDB BEFORE any network attempt and deleted only after the server
 * acknowledged it. If the browser closes, crashes or the network drops, the jobs survive and are
 * uploaded the next time the interview page opens (the server de-duplicates retries).
 *
 * Two independent FIFO lanes so alerts are not stuck behind a backlog of video:
 *   media:  chunk… → complete   (a segment's "complete" always follows its chunks)
 *   events: event → snapshot    (a snapshot always follows its event)
 * Retryable failures (network, 429, 5xx, retryable 409) back off exponentially and retry forever;
 * permanent failures (other 4xx) drop the job, since the server will never accept it.
 */
export type Lane = "media" | "events";

export type Job =
  | { kind: "chunk"; sessionId: string; segmentId: string; seq: number; blob: Blob; endOffsetMs: number }
  | { kind: "complete"; sessionId: string; segmentId: string; expectedChunks: number; durationMs: number | null; endedAt: string; reason: string }
  | { kind: "event"; sessionId: string; body: Record<string, unknown> }
  | { kind: "snapshot"; sessionId: string; clientEventId: string; blob: Blob; capturedAt: string };

export interface StoredJob {
  id: number;
  lane: Lane;
  job: Job;
  attempts: number;
}

export interface JobStore {
  add(lane: Lane, job: Job): Promise<number>;
  list(lane: Lane): Promise<StoredJob[]>;
  remove(id: number): Promise<void>;
  bump(id: number): Promise<void>;
}

export class MemoryJobStore implements JobStore {
  private seq = 0;
  private jobs = new Map<number, StoredJob>();
  async add(lane: Lane, job: Job) {
    const id = ++this.seq;
    this.jobs.set(id, { id, lane, job, attempts: 0 });
    return id;
  }
  async list(lane: Lane) {
    return [...this.jobs.values()].filter((j) => j.lane === lane).sort((a, b) => a.id - b.id);
  }
  async remove(id: number) {
    this.jobs.delete(id);
  }
  async bump(id: number) {
    const j = this.jobs.get(id);
    if (j) j.attempts++;
  }
}

const DB_NAME = "proctoring-uploads";
const STORE = "jobs";

export class IdbJobStore implements JobStore {
  private db: Promise<IDBDatabase>;
  constructor() {
    this.db = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const os = req.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
        os.createIndex("lane", "lane");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const r = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  async add(lane: Lane, job: Job) {
    return Number(await this.tx("readwrite", (s) => s.add({ lane, job, attempts: 0 })));
  }
  async list(lane: Lane) {
    const all = await this.tx<StoredJob[]>("readonly", (s) => s.index("lane").getAll(lane));
    return all.sort((a, b) => a.id - b.id);
  }
  async remove(id: number) {
    await this.tx("readwrite", (s) => s.delete(id));
  }
  async bump(id: number) {
    const db = await this.db;
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const s = t.objectStore(STORE);
      const g = s.get(id);
      g.onsuccess = () => {
        if (g.result) s.put({ ...g.result, attempts: (g.result.attempts ?? 0) + 1 });
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  }
}

export function createJobStore(): JobStore {
  try {
    if (typeof indexedDB !== "undefined") return new IdbJobStore();
  } catch {
    /* private mode etc. */
  }
  return new MemoryJobStore();
}

/** Outcome of one attempt. */
export type SendResult = "ok" | "retry" | "drop";
export type Sender = (job: Job) => Promise<{ result: SendResult; retryAfterMs?: number; response?: unknown }>;

export interface QueueStats {
  pending: number;
  failingSince: number | null;
  lastError: string | null;
  dropped: number;
}

export class UploadQueue {
  private running: Record<Lane, boolean> = { media: false, events: false };
  private wake: Record<Lane, (() => void) | null> = { media: null, events: null };
  private stopped = false;
  private stats: QueueStats = { pending: 0, failingSince: null, lastError: null, dropped: 0 };
  private listeners = new Set<(s: QueueStats) => void>();

  constructor(
    private readonly store: JobStore,
    private readonly send: Sender,
    private readonly opts: { baseDelayMs?: number; maxDelayMs?: number; onResponse?: (job: Job, response: unknown) => void } = {},
  ) {}

  subscribe(fn: (s: QueueStats) => void) {
    this.listeners.add(fn);
    fn(this.stats);
    return () => this.listeners.delete(fn);
  }

  private emit(patch: Partial<QueueStats>) {
    this.stats = { ...this.stats, ...patch };
    for (const l of this.listeners) l(this.stats);
  }

  private async refreshPending() {
    const [m, e] = await Promise.all([this.store.list("media"), this.store.list("events")]);
    this.emit({ pending: m.length + e.length });
  }

  /** Persists the job, then nudges its lane. Resolves once the job is durable. */
  async enqueue(job: Job) {
    const lane: Lane = job.kind === "event" || job.kind === "snapshot" ? "events" : "media";
    await this.store.add(lane, job);
    await this.refreshPending();
    this.kick(lane);
  }

  /** Starts processing everything persisted (including jobs left by an earlier page). */
  start() {
    this.stopped = false;
    void this.refreshPending();
    this.kick("media");
    this.kick("events");
  }

  stop() {
    this.stopped = true;
    this.wake.media?.();
    this.wake.events?.();
  }

  /** Retry now (e.g. the browser came back online). */
  flush() {
    this.wake.media?.();
    this.wake.events?.();
    this.kick("media");
    this.kick("events");
  }

  private kick(lane: Lane) {
    if (this.running[lane] || this.stopped) return;
    this.running[lane] = true;
    void this.drain(lane).finally(() => {
      this.running[lane] = false;
    });
  }

  private sleep(lane: Lane, ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wake[lane] = null;
        resolve();
      }, ms);
      this.wake[lane] = () => {
        clearTimeout(timer);
        this.wake[lane] = null;
        resolve();
      };
    });
  }

  private async drain(lane: Lane) {
    const base = this.opts.baseDelayMs ?? 1000;
    const max = this.opts.maxDelayMs ?? 30000;
    let failures = 0;
    while (!this.stopped) {
      const [next] = await this.store.list(lane);
      if (!next) return;
      let outcome: Awaited<ReturnType<Sender>>;
      try {
        outcome = await this.send(next.job);
      } catch (err) {
        outcome = { result: "retry" };
        this.emit({ lastError: (err as Error)?.message ?? "upload failed" });
      }
      if (outcome.result === "ok") {
        failures = 0;
        await this.store.remove(next.id);
        this.opts.onResponse?.(next.job, outcome.response);
        this.emit({ failingSince: null, lastError: null });
        await this.refreshPending();
        continue;
      }
      if (outcome.result === "drop") {
        await this.store.remove(next.id);
        this.emit({ dropped: this.stats.dropped + 1 });
        await this.refreshPending();
        continue;
      }
      failures++;
      await this.store.bump(next.id);
      this.emit({ failingSince: this.stats.failingSince ?? Date.now() });
      const backoff = Math.min(max, base * 2 ** Math.min(failures - 1, 8));
      const jitter = backoff * 0.2 * Math.random();
      await this.sleep(lane, Math.max(outcome.retryAfterMs ?? 0, backoff + jitter));
    }
  }

  /** Resolves when both lanes are empty (or after timeoutMs). */
  async idle(timeoutMs = 60000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const [m, e] = await Promise.all([this.store.list("media"), this.store.list("events")]);
      if (!m.length && !e.length) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }
}
