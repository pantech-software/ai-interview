import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { InterviewQuota } from '../src/models/InterviewQuota.js';
import { InterviewSession } from '../src/models/InterviewSession.js';
import { calendarDay, getQuota, networkOf, reserveInterviewSlot } from '../src/modules/quota/quota.service.js';
import { api, baseConfig, bearer, guest, installScript, registerUser, startSession } from './helpers.js';

const S = '/api/v1/interviews/sessions';
const original = {
  guest: env.GUEST_DAILY_INTERVIEW_LIMIT,
  user: env.USER_DAILY_INTERVIEW_LIMIT,
  network: env.GUEST_NETWORK_DAILY_INTERVIEW_LIMIT,
  tz: env.INTERVIEW_LIMIT_TIMEZONE,
};
afterEach(() => {
  env.GUEST_DAILY_INTERVIEW_LIMIT = original.guest;
  env.USER_DAILY_INTERVIEW_LIMIT = original.user;
  env.GUEST_NETWORK_DAILY_INTERVIEW_LIMIT = original.network;
  env.INTERVIEW_LIMIT_TIMEZONE = original.tz;
});

function create(token: string, opts: { key?: string; ip?: string; config?: Partial<typeof baseConfig> } = {}) {
  let r = api().post(S).set(bearer(token));
  if (opts.key) r = r.set('Idempotency-Key', opts.key);
  if (opts.ip) r = r.set('X-Forwarded-For', opts.ip);
  return r.send({ config: { ...baseConfig, ...opts.config } });
}

const quota = (token: string, ip?: string) => {
  const r = api().get('/api/v1/interviews/quota').set(bearer(token));
  return ip ? r.set('X-Forwarded-For', ip) : r;
};

describe('configuration', () => {
  it('defaults to 5 interviews/day for guests and 10 for registered users', () => {
    expect(env.GUEST_DAILY_INTERVIEW_LIMIT).toBe(5);
    expect(env.USER_DAILY_INTERVIEW_LIMIT).toBe(10);
    expect(env.INTERVIEW_LIMIT_TIMEZONE).toBe('UTC');
  });
});

describe('calendar day policy', () => {
  it('uses the UTC calendar day by default', () => {
    const d = calendarDay(new Date('2026-11-27T23:59:59Z'), 'UTC');
    expect(d.day).toBe('2026-11-27');
    expect(d.startsAt.toISOString()).toBe('2026-11-27T00:00:00.000Z');
    expect(d.resetsAt.toISOString()).toBe('2026-11-28T00:00:00.000Z');
  });

  it('honours a configured time zone, including non-hour offsets', () => {
    const d = calendarDay(new Date('2026-11-27T20:00:00Z'), 'Asia/Kolkata');
    expect(d.day).toBe('2026-11-28');
    expect(d.startsAt.toISOString()).toBe('2026-11-27T18:30:00.000Z');
    expect(d.resetsAt.toISOString()).toBe('2026-11-28T18:30:00.000Z');
  });

  it('handles DST transitions (23-hour day)', () => {
    const d = calendarDay(new Date('2026-03-08T12:00:00Z'), 'America/New_York');
    expect(d.day).toBe('2026-03-08');
    expect(d.startsAt.toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(d.resetsAt.toISOString()).toBe('2026-03-09T04:00:00.000Z');
  });

  it('resets at the start of the next calendar day, not 24h after the first interview', async () => {
    env.USER_DAILY_INTERVIEW_LIMIT = 2;
    const ctx = { userId: new Types.ObjectId().toString(), isGuest: false };
    const lateEvening = new Date('2026-11-27T23:30:00Z');
    await reserveInterviewSlot(ctx, lateEvening);
    await reserveInterviewSlot(ctx, lateEvening);
    await expect(reserveInterviewSlot(ctx, new Date('2026-11-27T23:59:00Z'))).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    // 31 minutes later is a new day.
    await expect(reserveInterviewSlot(ctx, new Date('2026-11-28T00:01:00Z'))).resolves.toBeTypeOf('function');
    expect((await getQuota(ctx, new Date('2026-11-28T00:02:00Z'))).remaining).toBe(1);
  });
});

describe('network identity', () => {
  it('groups IPv4-mapped addresses and IPv6 /64 prefixes', () => {
    expect(networkOf('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(networkOf('203.0.113.7')).toBe('203.0.113.7');
    expect(networkOf('2001:db8:1:2:a::1')).toBe(networkOf('2001:0db8:0001:0002:ffff:ffff:ffff:2'));
    expect(networkOf('2001:db8:1:2::1')).not.toBe(networkOf('2001:db8:1:3::1'));
  });
});

describe('guest limit', () => {
  it('allows GUEST_DAILY_INTERVIEW_LIMIT interviews, then rejects with a clear message', async () => {
    const t = await guest();
    for (let i = 0; i < 5; i++) {
      const res = await create(t).expect(201);
      expect(res.body.quota).toMatchObject({ accountType: 'guest', limit: 5, used: i + 1, remaining: 4 - i });
    }
    const res = await create(t).expect(429);
    expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
    expect(res.body.error.message).toMatch(/You have used all 5 guest interviews for today/);
    expect(res.body.error.message).toMatch(/resets at 00:00 UTC/);
    expect(res.body.error.message).toMatch(/free account to get 10 interviews per day/);
    expect(res.body.error.details).toMatchObject({ accountType: 'guest', limit: 5, remaining: 0, limitedBy: 'account', timezone: 'UTC' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(await InterviewSession.countDocuments()).toBe(5);
  });

  it('a new guest session from the same network does not reset the allowance', async () => {
    const a = await guest();
    for (let i = 0; i < 5; i++) await create(a, { ip: '198.51.100.10' }).expect(201);
    const b = await guest();
    expect((await quota(b, '198.51.100.10').expect(200)).body.quota).toMatchObject({ used: 0, remaining: 0, limitedBy: 'network' });
    const res = await create(b, { ip: '198.51.100.10' }).expect(429);
    expect(res.body.error.message).toMatch(/guest interview limit for your network/);
    // A different network is unaffected.
    await create(b, { ip: '198.51.100.99' }).expect(201);
  });

  it('GUEST_NETWORK_DAILY_INTERVIEW_LIMIT can be raised for shared networks', async () => {
    env.GUEST_DAILY_INTERVIEW_LIMIT = 1;
    env.GUEST_NETWORK_DAILY_INTERVIEW_LIMIT = 2;
    const a = await guest();
    await create(a).expect(201);
    await create(a).expect(429); // per-account limit
    const b = await guest();
    await create(b).expect(201);
    const c = await guest();
    expect((await create(c).expect(429)).body.error.details.limitedBy).toBe('network');
  });

  it('a limit of 0 blocks guest creation with an explicit message', async () => {
    env.GUEST_DAILY_INTERVIEW_LIMIT = 0;
    const res = await create(await guest()).expect(429);
    expect(res.body.error.message).toMatch(/Guest accounts cannot create interviews right now/);
  });
});

describe('registered user limit', () => {
  it('allows USER_DAILY_INTERVIEW_LIMIT interviews and is not affected by guest network usage', async () => {
    const g = await guest();
    for (let i = 0; i < 5; i++) await create(g).expect(201);
    const { token } = await registerUser();
    for (let i = 0; i < 10; i++) await create(token).expect(201);
    const res = await create(token).expect(429);
    expect(res.body.error.message).toMatch(/daily limit of 10 interviews/);
    expect(res.body.error.message).toMatch(/existing interviews and reports are still available/);
    // History is intact and readable after hitting the limit.
    const list = await api().get(`${S}?limit=50`).set(bearer(token)).expect(200);
    expect(list.body.total).toBe(10);
  });

  it('reads limits from the environment at request time', async () => {
    env.USER_DAILY_INTERVIEW_LIMIT = 2;
    const { token } = await registerUser();
    await create(token).expect(201);
    await create(token).expect(201);
    await create(token).expect(429);
  });

  it('a guest who registers keeps today’s usage and gets the registered limit', async () => {
    const t = await guest();
    for (let i = 0; i < 3; i++) await create(t).expect(201);
    const reg = await api()
      .post('/api/v1/auth/register')
      .set(bearer(t))
      .send({ name: 'Up', email: `up${randomUUID().slice(0, 6)}@example.com`, password: 'password123' })
      .expect(201);
    const q = (await quota(reg.body.accessToken).expect(200)).body.quota;
    expect(q).toMatchObject({ accountType: 'user', limit: 10, used: 3, remaining: 7 });
  });
});

describe('quota endpoint', () => {
  it('reports remaining interviews and the reset time', async () => {
    const t = await guest();
    const before = (await quota(t).expect(200)).body.quota;
    expect(before).toMatchObject({ accountType: 'guest', limit: 5, used: 0, remaining: 5, limitedBy: null, timezone: 'UTC' });
    expect(new Date(before.resetsAt).toISOString()).toBe(calendarDay().resetsAt.toISOString());
    await create(t).expect(201);
    expect((await quota(t).expect(200)).body.quota).toMatchObject({ used: 1, remaining: 4 });
  });

  it('counts interviews created today before counters existed (rollout)', async () => {
    const { token, user } = await registerUser();
    await InterviewSession.insertMany(
      Array.from({ length: 4 }, () => ({ userId: user.id, config: { ...baseConfig }, maxQuestions: 6, durationMinutes: 15 })),
    );
    expect((await quota(token).expect(200)).body.quota).toMatchObject({ used: 4, remaining: 6 });
    await create(token).expect(201);
    expect((await quota(token).expect(200)).body.quota).toMatchObject({ used: 5, remaining: 5 });
  });
});

describe('duplicate requests', () => {
  it('concurrent requests with the same Idempotency-Key create one interview and consume one slot', async () => {
    const t = await guest();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 6 }, () => create(t, { key })));
    const ids = new Set(results.map((r) => r.body.session?.id));
    expect(results.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    expect(ids.size).toBe(1);
    expect(await InterviewSession.countDocuments()).toBe(1);
    expect((await quota(t).expect(200)).body.quota).toMatchObject({ used: 1, remaining: 4 });
  });

  it('a retried request with the same key returns the same interview without consuming a slot', async () => {
    const t = await guest();
    const key = randomUUID();
    const first = await create(t, { key }).expect(201);
    const again = await create(t, { key }).expect(200);
    expect(again.body.session.id).toBe(first.body.session.id);
    expect(again.body.replayed).toBe(true);
    expect(again.body.quota.used).toBe(1);
  });

  it('a retry is still answered when the limit has been reached since', async () => {
    env.GUEST_DAILY_INTERVIEW_LIMIT = 1;
    const t = await guest();
    const key = randomUUID();
    const first = await create(t, { key }).expect(201);
    expect((await create(t, { key }).expect(200)).body.session.id).toBe(first.body.session.id);
    await create(t, { key: randomUUID() }).expect(429);
  });

  it('concurrent requests without a key never exceed the limit', async () => {
    env.GUEST_DAILY_INTERVIEW_LIMIT = 3;
    const t = await guest();
    const results = await Promise.all(Array.from({ length: 8 }, () => create(t)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
    expect(await InterviewSession.countDocuments()).toBe(3);
    expect((await InterviewQuota.findOne({ subject: /^user:/ }))!.count).toBe(3);
  });

  it('rejects malformed keys', async () => {
    await create(await guest(), { key: 'bad key!' }).expect(400);
  });
});

describe('failed creation does not consume a slot', () => {
  it('validation errors and unknown saved setups leave the count unchanged', async () => {
    const t = await guest();
    await api().post(S).set(bearer(t)).send({ config: { ...baseConfig, subject: '' } }).expect(400);
    await api().post(S).set(bearer(t)).send({ configId: new Types.ObjectId().toString() }).expect(404);
    expect((await quota(t).expect(200)).body.quota).toMatchObject({ used: 0, remaining: 5 });
  });
});

describe('voice and text modes', () => {
  it('voice interviews are created and started even when TTS is not configured', async () => {
    installScript();
    const t = await guest();
    const status = await api().get('/api/v1/voice/status').set(bearer(t)).expect(200);
    expect(status.body.tts.available).toBe(false);
    const voice = await create(t, { config: { mode: 'voice' } }).expect(201);
    expect(voice.body.session.config.mode).toBe('voice');
    const started = await startSession(t, voice.body.session.id);
    expect(started.status).toBe(200);
    expect(started.body.messages[0].role).toBe('interviewer');
    const text = await create(t, { config: { mode: 'text' } }).expect(201);
    expect((await startSession(t, text.body.session.id)).status).toBe(200);
  });
});
