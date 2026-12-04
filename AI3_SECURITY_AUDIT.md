# AI Interview – AI-3 Security Audit

**Scope:** `ai-interview-backend`, inspected 2026-12-04. **Audit only:** no application source, configuration, environment variable, authentication logic, or quota logic was changed. No finding is considered fixed.

## Executive conclusion

Critical finding confirmed. The app uses Express `req.ip` for the global/default limiter (`src/middleware/index.ts:109`), auth limiter (`src/modules/auth/auth.routes.ts:37`), guest quota (`src/modules/interviews/interviews.routes.ts:164,176`), and media limiter (`src/modules/proctoring/proctoring.routes.ts:78`). Express uses `app.set('trust proxy', 1)` (`src/app.ts:25`) without proxy-range or immediate-peer validation.

On a Render/Cloudflare path that appends to caller-provided `X-Forwarded-For`, an attacker can rotate the apparent IP. This resets IP buckets and changes the HMAC guest-network subject. Fresh guests then reset per-account limits, allowing repeated paid OpenRouter and ElevenLabs calls. Usage logging is after-the-fact, not a spend cap.

References: [Render application/DDoS guidance](https://render.com/articles/how-render-handles-ddos-attacks), [Render proxy/header discussion](https://render.com/articles/host-pocketbase-on-render), [Cloudflare HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/), [Cloudflare header guidance](https://developers.cloudflare.com/rules/transform/request-header-modification/).

## Existing architecture

* Express setup/order: `src/app.ts:22-62`; numeric `trust proxy`: line 25.
* Helmet, CORS with credentials, JSON limit, cookies, request IDs, errors: `src/app.ts:27-39,60-61`.
* Global API limiter runs before routers/auth: `src/app.ts:46-58`.
* MongoDB stores users, sessions, usage, and daily quota documents.
* Redis stores rate-limit state when `REDIS_URL` exists: `src/lib/kv.ts:43-82`, `src/server.ts:11-17`.
* Without Redis, `MemoryKV` is process-local: `src/lib/kv.ts:84-127,131-146`; `.env.example:11-12` calls this single-instance-only.
* A production/Render localhost Redis URL is discarded and replaced by memory: `src/config/env.ts:164-173`.

## Rate-limit inventory

Implementation: `src/middleware/index.ts:97-125`. Subject selection is custom key, then authenticated user ID, then `req.ip`, then `unknown` (line 109). Redis key construction is line 111. KV failure logs and calls `next()` at lines 119-123: **fail open**.

| Limiter | Location | Scope/finding |
|---|---|---|
| api | `src/app.ts:48` | Runs before auth, normally IP; IP-spoofable. Skips selected proctoring paths. |
| auth | `src/modules/auth/auth.routes.ts:33-38` | Explicit `req.ip`; protects register/login/guest but is spoofable. |
| answer | `src/modules/interviews/interviews.routes.ts:100,247,256` | Per authenticated account only. |
| image | `src/modules/images/images.routes.ts:13,19` | Per account; fresh guests reset it. |
| tts | `src/modules/voice/voice.routes.ts:19,28,54` | Per account; fresh guests reset it. |
| voice-test | `src/modules/voice/voice.routes.ts:46-49` | Real ElevenLabs synthesis per request. |
| media | `src/modules/proctoring/proctoring.routes.ts:78,99` | Explicit `req.ip`; spoofable. |
| rec-upload | `src/modules/proctoring/proctoring.routes.ts:173,177,198` | Per account; global limiter skipped for matching paths. |

No provider-cost limiter, token/character budget, global spend budget, or provider circuit breaker was found.

## Guest quota and auth

* `/auth/guest`: `src/modules/auth/auth.routes.ts:54-56`; only the IP-keyed auth limiter protects account creation. `createGuest()` persists a guest and issues access/refresh tokens: `src/modules/auth/auth.service.ts:86-89`.
* `/auth/register`: `src/modules/auth/auth.routes.ts:40-46`; same limiter. A valid guest token upgrades the same user (`src/modules/auth/auth.service.ts:49-59`); otherwise a new account is created at lines 62-69.
* Neither route accepts or verifies Turnstile. There is no guest-creation quota, device binding, proof-of-work, or email verification in this route.
* Policy is account plus network: `src/modules/quota/quota.service.ts:4-13`. IPv4 is used as-is and IPv6 is reduced to /64: lines 87-102.
* Network subject is `guestnet:<HMAC-SHA256(network)>`, keyed by `JWT_ACCESS_SECRET`: lines 104-106.
* Quota receives `req.ip`: `src/modules/interviews/interviews.routes.ts:162-176`; MongoDB counters are unique per subject/day and atomically incremented: `src/models/InterviewQuota.ts:9-23`, `src/modules/quota/quota.service.ts:188-209,267-287`.

The MongoDB counter is persistent and atomic, but the network dimension is only as strong as `req.ip`. Rotating apparent IP/network values plus fresh guests defeats the intended network quota.

## Forwarded-IP and proxy assessment

No application source reference to `X-Forwarded-For` or `CF-Connecting-IP` was found. No `req.ips` use was found. The app relies on Express implicit parsing through `req.ip`.

`req.ip` uses: `src/middleware/index.ts:109`; `src/modules/auth/auth.routes.ts:37`; `src/modules/interviews/interviews.routes.ts:164,176`; `src/modules/proctoring/proctoring.routes.ts:78,159`; `src/modules/proctoring/review.service.ts:46`.

`trust proxy = 1` trusts a hop count, not a verified proxy identity/range. It is unsafe when hop count varies or an upstream appends to caller input. There is no trusted proxy callback, CIDR validation, direct-origin restriction, or fail-closed resolver. Do not replace it with `trust proxy = true`.

Render publishes that traffic can pass through Cloudflare and Render load balancers and that application defenses remain the app's responsibility. Cloudflare documents normal `CF-Connecting-IP` behavior and Worker/subrequest exceptions. The repository does not prove the exact production path or eliminate a direct Render path; this must be verified.

## Spending paths

### OpenRouter

* Live interview provider: `src/modules/ai/providers/index.ts:7-15`; outbound key use: `src/modules/ai/providers/openrouter.ts:16-24`.
* Interview start/answer/retry: `src/modules/interviews/interviews.routes.ts:247-278`, `src/modules/engine/orchestrator.ts:159,269`.
* Evaluation: `src/modules/evaluation/evaluation.service.ts:237-244`.
* Transport retries and schema repair multiply calls: `src/modules/ai/llmClient.ts:89-240`, especially 109 and 145-187.
* Optional avatar generation: `src/modules/images/images.service.ts:25-53,106-148`; route `src/modules/images/images.routes.ts:10-22`.
* Usage records never block requests: `src/modules/usage/usage.service.ts:22-33`.

### ElevenLabs

* TTS: `src/modules/voice/voice.routes.ts:27-38`, `src/modules/voice/voice.service.ts:66-156`.
* Voice test performs real fixed-text synthesis: `src/modules/voice/voice.routes.ts:41-49`, `src/modules/voice/voice.service.ts:242-322`.
* TTS retries transient failures once: `src/modules/voice/voice.service.ts:120-145`.
* Cache/in-flight deduplication is process-local: `src/modules/voice/voice.service.ts:14-42`; it is not a budget.

## Storage and safeguards

| Control | Storage | Result |
|---|---|---|
| Guest/account quota | MongoDB | Shared/persistent if instances share URI; identity is spoofable. |
| Rate limits | Redis, or MemoryKV fallback | Shared only with Redis; fallback is per process; KV failure fails open. |
| TTS cache | Process memory | Not shared; duplicate provider calls can occur across instances. |
| Usage logs | MongoDB | Shared audit data; not enforcement. |

Existing safeguards include Helmet/CORS/body limits, Zod validation, bcrypt/dummy-hash login equalization, short-lived access JWTs, HTTP-only rotating refresh tokens with reuse revocation, owner-scoped queries, role checks, Socket.IO token/ownership checks, idempotency keys, provider timeouts/output validation, and usage logging.

Missing/insufficient: verified proxy chain, Turnstile/Siteverify, fail-closed bot verification, account-creation scarcity, global provider budget, shared-state invariant, fail-closed Redis behavior, and token/character spend caps.

## Root causes and exploitation

1. Unverified forwarded identity (`src/app.ts:25`).
2. The same tainted identity drives rate limits and guest network quota.
3. Guest creation is unlimited except for spoofable IP limiting.
4. Fresh guests reset per-account limits.
5. Provider calls are not guarded by spend budgets.
6. KV outage fails open (`src/middleware/index.ts:119-123`).
7. MemoryKV and TTS cache are process-local.

Attack sequence: rotate `X-Forwarded-For`; create guests; create/start/answer/evaluate interviews; call avatar/TTS/voice-test; repeat. Each account gets fresh account buckets and each apparent network gets a fresh guest-network subject. Retries/repairs amplify provider calls.

## Recommended fixes (not implemented)

### Verified IP

* Document actual ingress paths and block origin bypasses.
* Build one canonical resolver that validates the immediate peer, accepts `CF-Connecting-IP` only from a verified Cloudflare edge under a documented contract, otherwise resolves `X-Forwarded-For` right-to-left through explicit trusted ranges, strictly parses IPs, rejects unverified chains, and fails closed for security-sensitive identity.
* Use an explicit Express trust function or verified deployment policy. Never use `trust proxy = true`.
* Replace security-sensitive direct `req.ip` use in global/auth/media limiters, guest quota, and audit metadata.
* Test absent, spoofed, multi-value, malformed, mapped IPv4, IPv6, Worker, and alternate-origin paths.

### Turnstile

Add to both `/auth/guest` and `/auth/register` while preserving guest upgrade. Accept a token such as `turnstileToken`; call Cloudflare Siteverify server-side; fail closed for missing/invalid/expired tokens, Siteverify failure/timeout, or malformed responses; validate `success`, exact configured `hostname`, and route-specific `action`; verify before account creation.

### Spending

Add atomic shared reservations before every billable OpenRouter/ElevenLabs call. Account for retries/repairs, tokens, image calls, TTS characters, voice tests, concurrency, global daily budget, guest budget, and user budget. Exhaustion must fail closed without calling providers. Keep UsageLog for reconciliation, not enforcement. Add a kill switch and billing alerts.

### Shared state

Require shared production Redis when multiple instances are possible; block silent MemoryKV fallback. On Redis errors, fail closed for auth, guest creation, and provider-spend limiters. Replace/augment process-local TTS deduplication if cross-instance cost control is required.

## Required environment variables (proposed, not added)

* Turnstile: `TURNSTILE_SECRET_KEY`, `TURNSTILE_SITE_KEY`, `TURNSTILE_ALLOWED_HOSTNAMES`, `TURNSTILE_GUEST_ACTION`, `TURNSTILE_REGISTER_ACTION`, optional `TURNSTILE_VERIFY_TIMEOUT_MS`.
* Proxy: `TRUSTED_PROXY_MODE`, `TRUSTED_PROXY_CIDRS`, `TRUSTED_PROXY_HOPS` only for verified fixed topology, `REQUIRE_VERIFIED_CLIENT_IP=true`.
* Shared limits: existing `REDIS_URL` required in production; proposed `REQUIRE_SHARED_RATE_LIMIT_STORE=true`.
* Spending: `PROVIDER_SPEND_LIMIT_DAILY`, `GUEST_SPEND_LIMIT_DAILY`, `USER_SPEND_LIMIT_DAILY`, `OPENROUTER_MAX_TOKENS_PER_CALL`, `OPENROUTER_MAX_IMAGE_CALLS_PER_DAY`, `ELEVENLABS_MAX_CHARS_PER_CALL`, `ELEVENLABS_MAX_CHARS_DAILY`, `ELEVENLABS_MAX_VOICE_TESTS_DAILY`.

These are proposals only and were not added or changed.

## Testing plan

* Staging behind the exact production ingress: test absent, single, multi-value, changing, malformed, private/reserved, mapped headers; genuine Cloudflare; Worker; Render URL; custom hostname; private URL. Assert spoofed headers cannot change canonical identity and unverified paths fail closed.
* Exhaust guest network quota; repeat with rotated headers; assert no new allowance. Verify registration still upgrades the same guest and preserves history.
* Turnstile: reject missing, invalid, expired, wrong-action, wrong-hostname, malformed, and Siteverify timeout/error cases; accept only valid tokens.
* Two instances against one Redis must share one counter. Simulate Redis absence/outage and verify startup or sensitive requests fail closed.
* Stub providers and count outbound attempts including retries, repairs, evaluation, avatar, TTS, and voice-test. Verify reservations precede calls and concurrency/guest multiplication cannot exceed budgets.
* Run existing `auth.test.ts`, `quota.test.ts`, `conformance.test.ts`, `voice-realtime.test.ts`, and `proctoring.test.ts`, plus explicit forwarded-header and Turnstile regressions.

## Production checklist

- [ ] Confirm ingress topology and eliminate origin bypass paths.
- [ ] Implement/test verified client-IP resolution; never use `trust proxy = true`.
- [ ] Add Turnstile to guest/register with exact hostname/action and fail-closed Siteverify.
- [ ] Require shared production Redis and block MemoryKV fallback.
- [ ] Make auth/provider-spend limits fail closed on Redis failure.
- [ ] Add global, guest, user, concurrency, token, image, TTS, and voice-test budgets.
- [ ] Cap retries/repairs and account for them in reservations.
- [ ] Add provider kill switch, billing alerts, and abuse telemetry.
- [ ] Run staging proxy, quota, multi-instance, Redis-failure, Turnstile, and budget tests.
- [ ] Re-run backend tests and inspect logs for secret/PII leakage.
- [ ] Do not claim remediation until staging and production evidence is recorded.

## Audit status

**Critical findings open.** Assessment and recommendations only. No remediation was applied or verified.
