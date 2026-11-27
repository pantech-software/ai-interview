import { describe, expect, it } from 'vitest';
import { setKV, MemoryKV } from '../src/lib/kv.js';
import { api, bearer, createSession, guest, installScript, registerUser, startedInterview } from './helpers.js';

const refreshCookie = (cookies: string[] | string | undefined) => {
  const list = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
  return list.find((c) => c.startsWith('rt='))!.split(';')[0]!;
};

describe('authentication', () => {
  it('registers, logs in and returns the profile', async () => {
    const { token, email, password } = await registerUser();
    const me = await api().get('/api/v1/users/me').set(bearer(token)).expect(200);
    expect(me.body.user).toMatchObject({ email, isGuest: false });
    expect(me.body.user.passwordHash).toBeUndefined();

    const login = await api().post('/api/v1/auth/login').send({ email, password }).expect(200);
    expect(login.body.accessToken).toBeTruthy();
    await api().post('/api/v1/auth/login').send({ email, password: 'wrong-password' }).expect(401);
  });

  it('rejects duplicate emails and invalid input', async () => {
    const { email } = await registerUser();
    const dup = await api().post('/api/v1/auth/register').send({ name: 'X', email, password: 'password123' }).expect(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
    const bad = await api().post('/api/v1/auth/register').send({ name: '', email: 'nope', password: 'short' }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    expect(bad.body.error.details.map((d: any) => d.path).sort()).toEqual(['email', 'name', 'password']);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const { cookies } = await registerUser();
    const rt1 = refreshCookie(cookies);
    const r1 = await api().post('/api/v1/auth/refresh').set('Cookie', rt1).expect(200);
    const rt2 = refreshCookie(r1.headers['set-cookie']);
    expect(rt2).not.toBe(rt1);

    // Reusing the old token is detected and kills the whole family.
    await api().post('/api/v1/auth/refresh').set('Cookie', rt1).expect(401);
    await api().post('/api/v1/auth/refresh').set('Cookie', rt2).expect(401);
  });

  it('logout revokes the refresh token', async () => {
    const { cookies } = await registerUser();
    const rt = refreshCookie(cookies);
    await api().post('/api/v1/auth/logout').set('Cookie', rt).expect(204);
    await api().post('/api/v1/auth/refresh').set('Cookie', rt).expect(401);
  });

  it('requires a valid access token', async () => {
    await api().get('/api/v1/users/me').expect(401);
    await api().get('/api/v1/users/me').set(bearer('garbage')).expect(401);
    await api().get('/api/v1/interviews/sessions').expect(401);
  });

  it('guest accounts can be upgraded and keep their interview history', async () => {
    installScript();
    const token = await guest();
    const session = await createSession(token);
    const reg = await api()
      .post('/api/v1/auth/register')
      .set(bearer(token))
      .send({ name: 'Upgraded', email: 'upgrade@example.com', password: 'password123' })
      .expect(201);
    expect(reg.body.user.isGuest).toBe(false);
    const list = await api().get('/api/v1/interviews/sessions').set(bearer(reg.body.accessToken)).expect(200);
    expect(list.body.items.map((s: any) => s.id)).toContain(session.id);
  });

  it('changing the password revokes refresh sessions', async () => {
    const { token, cookies, password } = await registerUser();
    await api().post('/api/v1/users/me/password').set(bearer(token)).send({ currentPassword: password, newPassword: 'newpassword456' }).expect(204);
    await api().post('/api/v1/auth/refresh').set('Cookie', refreshCookie(cookies)).expect(401);
  });
});

describe('authorization and session ownership', () => {
  it('users cannot read, answer, end, evaluate or hear another user\'s session', async () => {
    installScript();
    const owner = await startedInterview();
    const intruder = await guest();
    const base = `/api/v1/interviews/sessions/${owner.sessionId}`;
    await api().get(base).set(bearer(intruder)).expect(404);
    await api().post(`${base}/start`).set(bearer(intruder)).set('Idempotency-Key', 'k-123456789').expect(404);
    await api()
      .post(`${base}/answer`)
      .set(bearer(intruder))
      .set('Idempotency-Key', 'k-123456789')
      .send({ questionMessageId: owner.first.id, content: 'hijack', inputMode: 'text' })
      .expect(404);
    await api().post(`${base}/complete`).set(bearer(intruder)).send({}).expect(404);
    await api().post(`${base}/retry`).set(bearer(intruder)).expect(404);
    await api().post(`${base}/evaluate`).set(bearer(intruder)).expect(404);
    await api().get(`${base}/report`).set(bearer(intruder)).expect(404);
    await api().post('/api/v1/voice/tts').set(bearer(intruder)).send({ sessionId: owner.sessionId, messageId: owner.first.id }).expect(404);
    const list = await api().get('/api/v1/interviews/sessions').set(bearer(intruder)).expect(200);
    expect(list.body.total).toBe(0);
  });

  it('returns 404 for malformed ids rather than 500', async () => {
    const token = await guest();
    await api().get('/api/v1/interviews/sessions/not-an-id').set(bearer(token)).expect(404);
    await api().get('/api/v1/interviews/setup/zzz').set(bearer(token)).expect(404);
  });

  it('saved configs are private to their owner', async () => {
    const a = await guest();
    const b = await guest();
    const cfg = await api()
      .post('/api/v1/interviews/setup')
      .set(bearer(a))
      .send({ interviewType: 'job', subject: 'Leadership', targetOrganization: 'Acme', role: 'Team lead', difficulty: 'advanced', language: 'en', mode: 'voice', durationMinutes: 15 })
      .expect(201);
    // question limit derived from duration
    expect(cfg.body.config).toMatchObject({ maxQuestions: 8, targetOrganization: 'Acme', role: 'Team lead', mode: 'voice' });
    await api().get(`/api/v1/interviews/setup/${cfg.body.config.id}`).set(bearer(b)).expect(404);
    await api().post('/api/v1/interviews/sessions').set(bearer(b)).send({ configId: cfg.body.config.id }).expect(404);
    const s = await api().post('/api/v1/interviews/sessions').set(bearer(a)).send({ configId: cfg.body.config.id }).expect(201);
    expect(s.body.session.config).toMatchObject({ subject: 'Leadership', targetOrganization: 'Acme', mode: 'voice' });
  });

  it('every interview, voice, image and usage route requires authentication', async () => {
    const id = '0123456789abcdef01234567';
    const routes: [string, string][] = [
      ['get', '/api/v1/interviews/options'],
      ['post', '/api/v1/interviews/setup'],
      ['get', '/api/v1/interviews/setup'],
      ['post', '/api/v1/interviews/sessions'],
      ['get', '/api/v1/interviews/sessions'],
      ['get', `/api/v1/interviews/sessions/${id}`],
      ['post', `/api/v1/interviews/sessions/${id}/start`],
      ['post', `/api/v1/interviews/sessions/${id}/answer`],
      ['post', `/api/v1/interviews/sessions/${id}/complete`],
      ['post', `/api/v1/interviews/sessions/${id}/evaluate`],
      ['get', `/api/v1/interviews/sessions/${id}/report`],
      ['get', '/api/v1/voice/status'],
      ['post', '/api/v1/voice/tts'],
      ['post', '/api/v1/voice/transcribe'],
      ['get', '/api/v1/images/status'],
      ['post', '/api/v1/images/avatar'],
      ['get', '/api/v1/usage'],
      ['get', '/api/v1/users/me'],
      ['patch', '/api/v1/users/me'],
    ];
    for (const [method, path] of routes) {
      const res = await (api() as any)[method](path);
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(401);
    }
  });
});

describe('request validation and rate limiting', () => {
  it('validates interview configuration', async () => {
    const token = await guest();
    const res = await api()
      .post('/api/v1/interviews/sessions')
      .set(bearer(token))
      .send({ config: { interviewType: 'nope', subject: '', difficulty: 'x', language: 'xx', durationMinutes: 500 } })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('accepts only the supported types, difficulties, languages and durations', async () => {
    const token = await guest();
    const ok = { interviewType: 'visa', subject: 'Student visa', difficulty: 'beginner', language: 'bn', mode: 'text', durationMinutes: 30 };
    const created = await api().post('/api/v1/interviews/sessions').set(bearer(token)).send({ config: ok }).expect(201);
    expect(created.body.session).toMatchObject({ maxQuestions: 14, durationMinutes: 30 });
    const bads: Record<string, unknown>[] = [
      { durationMinutes: 20 },
      { difficulty: 'expert' },
      { language: 'fr' },
      { interviewType: 'behavioral' },
      { mode: 'video' },
      { applicationId: 'abc' }, // no portal / application concepts are accepted
    ];
    for (const bad of bads) {
      const res = await api().post('/api/v1/interviews/sessions').set(bearer(token)).send({ config: { ...ok, ...bad } });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('exposes the interview options catalogue', async () => {
    const token = await guest();
    const { body } = await api().get('/api/v1/interviews/options').set(bearer(token)).expect(200);
    expect(body.options.types.map((t: any) => t.value)).toEqual(['university_admission', 'job', 'technical', 'visa', 'general']);
    expect(body.options.difficulties.map((d: any) => d.value)).toEqual(['beginner', 'intermediate', 'advanced']);
    expect(body.options.languages.map((l: any) => l.value)).toEqual(['en', 'bn', 'hi']);
    expect(body.options.durations).toEqual([10, 15, 30]);
    expect(body.options.modes.map((m: any) => m.value)).toEqual(['voice', 'text']);
  });

  it('rejects malformed JSON with 400', async () => {
    const token = await guest();
    await api().post('/api/v1/interviews/sessions').set(bearer(token)).set('Content-Type', 'application/json').send('{bad json').expect(400);
  });

  it('enforces the guest daily session quota', async () => {
    const token = await guest();
    for (let i = 0; i < 5; i++) await createSession(token);
    const res = await api().post('/api/v1/interviews/sessions').set(bearer(token)).send({ config: { interviewType: 'general', subject: 'Anything', difficulty: 'beginner', language: 'en', durationMinutes: 10 } }).expect(429);
    expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
  });

  it('rate limits requests per subject with Retry-After', async () => {
    const { rateLimit } = await import('../src/middleware/index.js');
    const express = (await import('express')).default;
    const { errorHandler, requestId } = await import('../src/middleware/index.js');
    setKV(new MemoryKV());
    const app = express();
    app.use(requestId);
    app.get('/x', rateLimit({ name: 'test', max: 3, windowSeconds: 60, key: () => 'same' }), (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);
    const request = (await import('supertest')).default;
    for (let i = 0; i < 3; i++) await request(app).get('/x').expect(200);
    const limited = await request(app).get('/x').expect(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});
