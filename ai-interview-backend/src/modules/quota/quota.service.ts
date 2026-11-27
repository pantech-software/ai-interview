/**
 * Daily interview-creation limits.
 *
 * Policy
 * - "Daily" is the calendar day in INTERVIEW_LIMIT_TIMEZONE (default UTC); counts reset at 00:00
 *   there, for every user, regardless of the browser's time zone.
 * - Registered accounts: USER_DAILY_INTERVIEW_LIMIT per account.
 * - Guests: GUEST_DAILY_INTERVIEW_LIMIT per guest account AND GUEST_NETWORK_DAILY_INTERVIEW_LIMIT
 *   across all guest accounts from the same network, so a new guest session (cleared cookies,
 *   private window) does not get a fresh allowance.
 * - A slot is consumed when an interview is created, atomically (no check-then-insert race), and
 *   given back only if the creation itself fails. Deleting/abandoning interviews never refunds.
 * - A guest who registers keeps the same account id, so today's usage carries over.
 */
import { createHmac } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { InterviewQuota } from '../../models/InterviewQuota.js';
import { InterviewSession } from '../../models/InterviewSession.js';

/** Counters are kept this long after their day ends (for support/debugging), then TTL-deleted. */
const RETENTION_MS = 3 * 24 * 3600 * 1000;

// ---------------------------------------------------------------------------------------------
// Calendar day in a fixed server-side time zone
// ---------------------------------------------------------------------------------------------
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

function wallClock(date: Date, tz: string) {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(date)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { y: p.year!, m: p.month!, d: p.day!, h: p.hour! % 24, mi: p.minute!, s: p.second! };
}

/** Offset of `tz` from UTC at `date`, in ms (positive east of UTC). */
function offsetMs(date: Date, tz: string) {
  const w = wallClock(date, tz);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - Math.floor(date.getTime() / 1000) * 1000;
}

/** The instant of 00:00 on y-m-d in `tz` (Date.UTC normalises day overflow, e.g. d = 32). */
function zonedMidnight(y: number, m: number, d: number, tz: string): Date {
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - offsetMs(new Date(wall), tz);
  t = wall - offsetMs(new Date(t), tz); // second pass settles DST transitions
  return new Date(t);
}

export interface CalendarDay {
  /** YYYY-MM-DD in the policy time zone. */
  day: string;
  startsAt: Date;
  resetsAt: Date;
  timezone: string;
}

export function calendarDay(now = new Date(), tz = env.INTERVIEW_LIMIT_TIMEZONE): CalendarDay {
  const w = wallClock(now, tz);
  const day = `${w.y}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
  return { day, startsAt: zonedMidnight(w.y, w.m, w.d, tz), resetsAt: zonedMidnight(w.y, w.m, w.d + 1, tz), timezone: tz };
}

// ---------------------------------------------------------------------------------------------
// Guest network identity (never stored raw)
// ---------------------------------------------------------------------------------------------
/** IPv4 address, or the /64 prefix of an IPv6 address (one household/device typically owns a /64). */
export function networkOf(ip: string): string {
  let a = ip.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1]!;
  if (isIPv4(a) || !isIPv6(a)) return a;
  const [head, tail] = a.includes('::') ? a.split('::') : [a, undefined];
  const groups = (s: string | undefined) =>
    s ? s.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : [];
  const h = groups(head);
  const t = groups(tail);
  const all = [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${all.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

function networkSubject(ip: string) {
  const digest = createHmac('sha256', env.JWT_ACCESS_SECRET).update(networkOf(ip)).digest('hex').slice(0, 32);
  return `guestnet:${digest}`;
}

// ---------------------------------------------------------------------------------------------
// Limits and counters
// ---------------------------------------------------------------------------------------------
export interface QuotaContext {
  userId: string;
  isGuest: boolean;
  /** Client IP (req.ip). Required to enforce the guest network limit. */
  ip?: string;
}

export interface QuotaStatus {
  accountType: 'guest' | 'user';
  /** Per-account daily limit. */
  limit: number;
  /** Interviews this account created today. */
  used: number;
  /** Interviews that can still be created today (accounts for the guest network limit). */
  remaining: number;
  /** What is exhausted when remaining is 0. */
  limitedBy: 'account' | 'network' | null;
  day: string;
  resetsAt: string;
  timezone: string;
}

export function limitsFor(isGuest: boolean) {
  return isGuest
    ? {
        account: env.GUEST_DAILY_INTERVIEW_LIMIT,
        network: env.GUEST_NETWORK_DAILY_INTERVIEW_LIMIT ?? env.GUEST_DAILY_INTERVIEW_LIMIT,
      }
    : { account: env.USER_DAILY_INTERVIEW_LIMIT, network: null };
}

interface Counter {
  subject: string;
  limit: number;
  kind: 'account' | 'network';
  /** Account counters are seeded from interviews already created today (see seedAccountCounter). */
  userId?: string;
}

function countersFor(ctx: QuotaContext): Counter[] {
  const limits = limitsFor(ctx.isGuest);
  const counters: Counter[] = [{ subject: `user:${ctx.userId}`, limit: limits.account, kind: 'account', userId: ctx.userId }];
  if (ctx.isGuest && limits.network !== null && ctx.ip) {
    counters.push({ subject: networkSubject(ctx.ip), limit: limits.network, kind: 'network' });
  }
  return counters;
}

async function sessionsCreatedSince(userId: string, since: Date) {
  if (!Types.ObjectId.isValid(userId)) return 0;
  return InterviewSession.countDocuments({ userId, createdAt: { $gte: since } });
}

async function currentCount(c: Counter, day: CalendarDay): Promise<number> {
  const doc = await InterviewQuota.findOne({ subject: c.subject, day: day.day }).lean();
  if (doc) return doc.count;
  // No counter yet today: interviews created before this counter existed (e.g. right after
  // deploying it) still count, so the account counter starts from today's history.
  return c.userId ? sessionsCreatedSince(c.userId, day.startsAt) : 0;
}

/** Creates today's account counter from existing interviews if it does not exist yet. */
async function seedAccountCounter(c: Counter, day: CalendarDay) {
  if (!c.userId || (await InterviewQuota.exists({ subject: c.subject, day: day.day }))) return;
  const count = await sessionsCreatedSince(c.userId, day.startsAt);
  try {
    await InterviewQuota.updateOne(
      { subject: c.subject, day: day.day },
      { $setOnInsert: { count, expiresAt: new Date(day.resetsAt.getTime() + RETENTION_MS) } },
      { upsert: true },
    );
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err; // a concurrent request seeded it
  }
}

/**
 * Atomically takes one slot if count < limit. The filter only matches a counter with room left;
 * when the counter is full the upsert collides with the unique (subject, day) index (E11000).
 */
async function take(c: Counter, day: CalendarDay): Promise<boolean> {
  if (c.limit <= 0) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await InterviewQuota.updateOne(
        { subject: c.subject, day: day.day, count: { $lt: c.limit } },
        { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(day.resetsAt.getTime() + RETENTION_MS) } },
        { upsert: true },
      );
      return true;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      // First attempt may have lost a race to create the counter; the retry then matches the
      // existing document if it still has room. A second collision means it is full.
    }
  }
  return false;
}

async function giveBack(c: Counter, day: CalendarDay) {
  await InterviewQuota.updateOne({ subject: c.subject, day: day.day, count: { $gt: 0 } }, { $inc: { count: -1 } });
}

export async function getQuota(ctx: QuotaContext, now = new Date()): Promise<QuotaStatus> {
  const day = calendarDay(now);
  const counters = countersFor(ctx);
  const counts = await Promise.all(counters.map((c) => currentCount(c, day)));
  let remaining = Infinity;
  let limitedBy: QuotaStatus['limitedBy'] = null;
  counters.forEach((c, i) => {
    const left = Math.max(0, c.limit - counts[i]!);
    if (left < remaining) remaining = left;
    if (left === 0 && !limitedBy) limitedBy = c.kind;
  });
  return {
    accountType: ctx.isGuest ? 'guest' : 'user',
    limit: counters[0]!.limit,
    used: counts[0]!,
    remaining,
    limitedBy,
    day: day.day,
    resetsAt: day.resetsAt.toISOString(),
    timezone: day.timezone,
  };
}

function untilText(ms: number) {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h${m ? ` ${m}m` : ''}` : `${m}m`;
}

export function quotaExceededError(status: QuotaStatus, now = new Date()): AppError {
  const resetsAt = new Date(status.resetsAt);
  const reset = `Your limit resets at 00:00 ${status.timezone} (in ${untilText(resetsAt.getTime() - now.getTime())}).`;
  const userLimit = env.USER_DAILY_INTERVIEW_LIMIT;
  const upsell = userLimit > status.limit ? ` Create a free account to get ${userLimit} interviews per day.` : '';
  let message: string;
  if (status.limit === 0) {
    message =
      status.accountType === 'guest'
        ? `Guest accounts cannot create interviews right now. Sign in or create a free account to continue.`
        : 'Creating interviews is currently disabled.';
  } else if (status.accountType === 'user') {
    message = `You have reached your daily limit of ${status.limit} interviews. ${reset} Your existing interviews and reports are still available.`;
  } else if (status.limitedBy === 'network') {
    message = `The daily guest interview limit for your network has been reached. ${reset}${upsell || ' Sign in to continue.'}`;
  } else {
    message = `You have used all ${status.limit} guest interviews for today. ${reset}${upsell}`;
  }
  const retryAfterSeconds = Math.max(1, Math.ceil((resetsAt.getTime() - now.getTime()) / 1000));
  return new AppError(429, 'QUOTA_EXCEEDED', message, { ...status, remaining: 0, retryAfterSeconds });
}

/**
 * Takes one creation slot for every applicable counter, or none (all-or-nothing).
 * Throws QUOTA_EXCEEDED when any counter is full. Returns a function that gives the slots back,
 * to be called only if the interview could not be created.
 */
export async function reserveInterviewSlot(ctx: QuotaContext, now = new Date()): Promise<() => Promise<void>> {
  const day = calendarDay(now);
  const counters = countersFor(ctx);
  const taken: Counter[] = [];
  const release = async () => {
    await Promise.all(taken.map((c) => giveBack(c, day)));
  };
  for (const c of counters) {
    await seedAccountCounter(c, day);
    if (!(await take(c, day))) {
      await release();
      throw quotaExceededError(await getQuota(ctx, now), now);
    }
    taken.push(c);
  }
  return release;
}
