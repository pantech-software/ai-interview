/**
 * End-to-end smoke test against a RUNNING backend (real MongoDB + Redis).
 *   npx tsx scripts/e2e-smoke.ts [baseUrl]
 * Works with LLM_PROVIDER=mock or a real OpenRouter key.
 */
import { randomUUID } from 'node:crypto';
import { io } from 'socket.io-client';

const BASE = process.argv[2] ?? 'http://localhost:4000';
const API = `${BASE}/api/v1`;
let failures = 0;

function check(cond: unknown, label: string) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}`);
  }
}

async function call(path: string, opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string>; cookie?: string } = {}) {
  const res = await fetch(`${API}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      Origin: 'http://localhost:3100',
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const type = res.headers.get('content-type') ?? '';
  const body = type.includes('json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, body: body as any, headers: res.headers };
}

async function main() {
  console.log(`E2E smoke against ${BASE}`);

  // --- auth ---
  const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
  const reg = await call('/auth/register', { method: 'POST', body: { name: 'E2E', email, password: 'password123' } });
  check(reg.status === 201 && reg.body.accessToken, 'register');
  const cookie = (reg.headers.get('set-cookie') ?? '').split(';')[0]!;
  check(cookie.startsWith('rt='), 'refresh cookie set (httpOnly)');
  const refreshed = await call('/auth/refresh', { method: 'POST', cookie });
  check(refreshed.status === 200, 'refresh rotates');
  const token: string = refreshed.body.accessToken;
  const cors = await fetch(`${API}/users/me`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:3100', 'Access-Control-Request-Method': 'GET' } });
  check(cors.headers.get('access-control-allow-credentials') === 'true', 'CORS allows credentials for frontend origin');

  const options = await call('/interview-configs/options', { token });
  check(options.body.options.types.length === 7, 'config options');

  // --- session ---
  const created = await call('/sessions', {
    method: 'POST',
    token,
    body: { config: { interviewType: 'technical', subject: 'PostgreSQL performance', difficulty: 'intermediate', language: 'en', durationMinutes: 10, maxQuestions: 4 } },
  });
  check(created.status === 201, 'create session');
  const sid: string = created.body.session.id;

  // --- socket (through Redis adapter) ---
  const socket = io(BASE, { auth: { token }, transports: ['websocket'] });
  const pushed = new Map<string, any>();
  let reportReady = false;
  socket.on('session:message', (p) => pushed.set(p.message.id, p.message));
  socket.on('report:ready', () => (reportReady = true));
  const joined = await socket.timeout(5000).emitWithAck('session:join', { sessionId: sid });
  check(joined.ok, 'socket joined own session room');

  const start = await call(`/sessions/${sid}/start`, { method: 'POST', token, headers: { 'Idempotency-Key': randomUUID() } });
  check(start.status === 200 && start.body.messages.length === 1, 'start: greeting + first question');
  console.log(`       interviewer: ${start.body.messages[0].content}`);

  // concurrency: same answer, same key, 5 times in parallel against real Mongo
  let q = start.body.messages[0];
  const key = randomUUID();
  const parallel = await Promise.all(
    Array.from({ length: 5 }, () =>
      call(`/sessions/${sid}/answers`, { method: 'POST', token, headers: { 'Idempotency-Key': key }, body: { questionMessageId: q.id, content: 'Indexes and EXPLAIN ANALYZE are where I start.', inputMode: 'text' } }),
    ),
  );
  const ok = parallel.filter((r) => r.status === 200);
  check(ok.length >= 1 && parallel.every((r) => r.status === 200 || r.body.error?.code === 'SESSION_BUSY'), `concurrent same-key submits: ${parallel.map((r) => r.status).join(',')}`);
  q = ok[0]!.body.interviewerMessage;

  let completed = ok[0]!.body.completed;
  const answers = ['I would add a composite index matching the WHERE and ORDER BY.', 'Vacuum and autovacuum tuning, plus checking bloat with pgstattuple.', 'Partitioning by date and using connection pooling with PgBouncer.'];
  for (let i = 0; !completed && i < 6; i++) {
    const r = await call(`/sessions/${sid}/answers`, { method: 'POST', token, headers: { 'Idempotency-Key': randomUUID() }, body: { questionMessageId: q.id, content: answers[i % answers.length], inputMode: i === 0 ? 'voice' : 'text' } });
    check(r.status === 200, `answer ${i + 2} → ${r.body.interviewerMessage?.kind}`);
    q = r.body.interviewerMessage;
    completed = r.body.completed;
    console.log(`       interviewer: ${q.content}`);
  }
  check(completed, 'interview completed by the backend');

  // --- consistency ---
  const state = await call(`/sessions/${sid}`, { token });
  const msgs: any[] = state.body.messages;
  check(msgs.every((m, i) => m.seq === i + 1), 'messages have contiguous seq');
  check(state.body.session.questionCount <= 4, `question limit respected (${state.body.session.questionCount}/4)`);
  check(state.body.session.status === 'completed', 'status completed');
  check(msgs.filter((m) => m.role === 'candidate').length === msgs.filter((m) => m.role === 'interviewer').length - 1, 'one answer per question');
  await new Promise((r) => setTimeout(r, 500));
  const mismatched = msgs.filter((m) => pushed.has(m.id) && pushed.get(m.id).content !== m.content);
  check(pushed.size >= msgs.length - 1 && mismatched.length === 0, `socket-pushed messages identical to REST (${pushed.size} pushed)`);

  // --- voice ---
  const speech = await call(`/sessions/${sid}/messages/${msgs[0].id}/speech`, { token });
  check(speech.status === 200 && (speech.body as ArrayBuffer).byteLength > 44, `speech audio (${speech.headers.get('content-type')})`);

  // --- report ---
  let report: any = null;
  for (let i = 0; i < 40 && !report; i++) {
    const r = await call(`/sessions/${sid}/report`, { token });
    if (r.status === 200) report = r.body.report;
    else await new Promise((res) => setTimeout(res, 500));
  }
  check(report, 'report generated');
  check(reportReady, 'report:ready pushed over socket');
  if (report) {
    console.log(`       overall score: ${report.overallScore}, feedback entries: ${report.questionFeedback.length}`);
    check(report.questionFeedback.length === msgs.filter((m) => m.role === 'interviewer' && m.kind !== 'closing').length, 'feedback for every question');
  }

  const stats = await call('/users/me/stats', { token });
  check(stats.body.stats.totalInterviews === 1 && stats.body.stats.evaluated === 1, 'dashboard stats');
  const history = await call('/sessions?page=1&limit=10', { token });
  check(history.body.total === 1, 'history list');
  const usage = await call('/usage/me', { token });
  check(usage.body.usage.totals.calls > 0, `usage tracked (${usage.body.usage.totals.calls} calls)`);

  // ownership via another user
  const other = await call('/auth/guest', { method: 'POST', body: {} });
  check((await call(`/sessions/${sid}`, { token: other.body.accessToken })).status === 404, 'other users cannot access the session');

  socket.disconnect();
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
