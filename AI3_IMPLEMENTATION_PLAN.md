# AI Interview – AI-3 Security Implementation Plan

**Source:** `AI3_SECURITY_AUDIT.md` (read in full).
**Scope:** Implementation plan only. No code, database schema, Redis data, Cloudflare configuration, or Render environment variables were modified.
**Goal:** Remediate every confirmed Critical finding while preserving existing authentication, guest upgrade, interview, voice, image, evaluation, proctoring, and realtime functionality.

## Confirmed Critical findings covered

1. `trust proxy = 1` and implicit `req.ip` can accept a rotating caller-controlled forwarded identity.
2. The same identity drives global/auth/media rate limits and guest-network quota.
3. Guest creation has no scarce-operation control beyond the spoofable IP limiter.
4. Fresh guest accounts reset per-account interview, image, TTS, and voice-test limits.
5. OpenRouter and ElevenLabs calls have no enforceable shared spend budget.
6. Redis/KV failures fail open for rate limiting.
7. MemoryKV and the TTS cache are process-local and are unsafe as multi-instance cost controls.

## Design constraints

* Do not rewrite JWT, refresh-token, guest-upgrade, password, or ownership flows.
* Preserve existing endpoint paths and successful response shapes unless a new Turnstile field is added to the request body.
* Keep existing per-account quotas and route limiters as defense in depth.
* Add controls at boundaries: request identity, account creation, provider authorization, and shared state.
* Every security-sensitive control must fail closed when its required dependency is unavailable.
* Roll out behind feature/configuration gates where practical, with observable metrics before enforcement.

## Phase 0 – Baseline, topology, and cost inventory

**Purpose:** Remove deployment uncertainty before changing trust policy or rejecting traffic.

### Files to modify

* `AI3_IMPLEMENTATION_PLAN.md` only for this planning phase; no application file changes.
* During implementation, add deployment/runbook documentation in a new `docs/security/AI3_DEPLOYMENT.md` or the repository's existing operations documentation location.
* Add tests in new focused files rather than rewriting existing tests.

### Work

* Confirm all production ingress paths: Cloudflare custom hostname, Render public URL, redirects, Workers, tunnels, private/internal traffic, health checks, and staging.
* Verify whether the origin can be reached without Cloudflare and whether Cloudflare always overwrites `CF-Connecting-IP` for the chosen path.
* Capture the actual socket peer, forwarded headers, and Express-derived values in a temporary redacted staging diagnostic. Do not log full request headers or secrets in production.
* Inventory provider operations, retry multipliers, token/character limits, and current billing alert thresholds.
* Establish baseline metrics: guest creations, registrations, interviews, OpenRouter attempts/tokens, ElevenLabs characters/calls, Redis errors, and rate-limit rejections.

### Exit criteria

* Approved ingress diagram and trusted proxy contract.
* Confirmed Cloudflare hostnames and actions for Turnstile.
* Confirmed Redis/Render Key Value instance shared by every backend instance.
* Approved spend units and emergency kill-switch procedure.

### Rollback

No runtime change. Remove only temporary staging diagnostics and restore normal logging.

## Phase 1 – Canonical verified client-IP resolver

**Purpose:** Ensure IP-based controls never use arbitrary client-supplied forwarding headers.

### Exact files to modify

* `ai-interview-backend/src/lib/clientIp.ts` – new resolver module and typed result.
* `ai-interview-backend/src/config/env.ts` – add and validate proxy settings.
* `ai-interview-backend/src/app.ts` – install resolver middleware and replace numeric proxy trust with an explicit policy.
* `ai-interview-backend/src/middleware/index.ts` – use the canonical identity for default rate limiting and fail closed where required.
* `ai-interview-backend/src/modules/auth/auth.routes.ts` – use canonical IP for the auth limiter.
* `ai-interview-backend/src/modules/interviews/interviews.routes.ts` – pass canonical IP to quota status/session creation.
* `ai-interview-backend/src/modules/proctoring/proctoring.routes.ts` – use canonical IP for media limiting and consent metadata.
* `ai-interview-backend/src/modules/proctoring/review.service.ts` – use canonical IP for access audit metadata.
* `ai-interview-backend/.env.example` – document proxy settings only after the implementation contract is approved.
* New tests: `ai-interview-backend/tests/client-ip.test.ts`, `ai-interview-backend/tests/proxy-security.test.ts`.

### Implementation shape

* Resolve the immediate socket peer before trusting any forwarding header.
* In Cloudflare mode, accept `CF-Connecting-IP` only when the immediate peer is in the maintained Cloudflare CIDR set and the deployment contract excludes untrusted Worker/direct paths.
* In explicit-range mode, resolve `X-Forwarded-For` right-to-left through configured trusted proxy ranges, with strict IP parsing and a bounded chain length.
* Treat caller-supplied `CF-Connecting-IP`, `X-Forwarded-For`, `True-Client-IP`, and `X-Real-IP` as untrusted when the peer is not trusted.
* Store a canonical verified IP on the request, plus a verification status/reason for metrics. Do not use raw `req.ips` for security decisions.
* Configure Express with an explicit trust function or no forwarded-header trust where the resolver does the work. Do not use `trust proxy = true`.
* Preserve `req.ip` only for non-security compatibility if needed; all rate-limit/quota decisions must use the canonical resolver.

### Environment variables

* `TRUSTED_PROXY_MODE=cloudflare|explicit-ranges|direct`.
* `TRUSTED_PROXY_CIDRS` – controlled comma-separated ingress CIDRs; required for explicit-ranges and Cloudflare modes.
* `TRUSTED_PROXY_HOPS` only if Phase 0 proves a fixed topology; never use it as a general fallback.
* `REQUIRE_VERIFIED_CLIENT_IP=true` in production.
* Optional `CLIENT_IP_MAX_CHAIN_LENGTH` with a conservative bound.

### Tests

* No headers: direct peer is used or request fails closed according to mode.
* Spoofed single/multiple `X-Forwarded-For` values cannot change identity.
* Caller-supplied `CF-Connecting-IP` is ignored from an untrusted peer.
* Genuine trusted Cloudflare request resolves the expected address.
* Malformed, private/reserved, IPv4-mapped, IPv6, oversized, and ambiguous chains are handled deterministically.
* Render URL, Cloudflare hostname, Worker path, and internal path match the documented policy.
* Existing auth/quota/proctoring tests continue to pass.

### Rollback

* Keep the previous runtime behind a deployment revision.
* If legitimate traffic is rejected, temporarily set the approved compatibility mode to the verified fixed topology from Phase 0; do not set `trust proxy = true`.
* Disable only the new enforcement flag after reviewing logs; retain canonical-IP telemetry.

## Phase 2 – Shared Redis prerequisite and fail-closed rate limiting

**Purpose:** Prevent horizontal scaling and Redis outages from multiplying or removing limits.

### Exact files to modify

* `ai-interview-backend/src/config/env.ts` – require shared Redis in production/multi-instance mode.
* `ai-interview-backend/src/server.ts` – startup health check and fail-fast policy for missing/unready shared Redis.
* `ai-interview-backend/src/lib/kv.ts` – expose readiness/error state and retain MemoryKV only for tests/local single-instance mode.
* `ai-interview-backend/src/middleware/index.ts` – add per-limiter failure policy; auth, guest, provider-spend, and other abuse-sensitive limiters fail closed.
* `ai-interview-backend/.env.example` – document required Redis settings.
* New tests: `ai-interview-backend/tests/kv-failure.test.ts`, `ai-interview-backend/tests/multi-instance-rate-limit.test.ts`.

### Redis changes

* Use one Render Key Value/Redis instance and namespace for all backend instances.
* Keep existing rate-limit keys compatible where possible: `rl:<name>:<subject>:<bucket>`.
* Add a versioned prefix such as `ai3:v1:` only if key migration/isolation is needed; old keys may expire naturally.
* Add atomic primitives for future reservations: increment-with-limit, TTL creation, and safe rollback/release. Prefer Lua scripts or Redis transactions for check-and-consume.
* Do not store raw IP addresses in Redis keys; use the canonical IP or a keyed digest.

### Behavior

* Production startup fails if `REQUIRE_SHARED_RATE_LIMIT_STORE=true` and Redis is missing/unready.
* Redis errors return a controlled 503/429 for sensitive controls instead of `next()`.
* Non-security observability may remain available, but it must not bypass provider-spend or account-creation limits.
* Preserve existing successful rate-limit headers and `Retry-After` behavior.

### Rollback

* Revert to the previous deployment only if Redis connectivity causes an availability incident.
* Do not re-enable production MemoryKV or fail-open provider/account controls as a rollback.
* If necessary, temporarily reduce traffic or disable billable features with the kill switch from Phase 4.

## Phase 3 – Cloudflare Turnstile on guest creation and registration

**Purpose:** Make account creation a verified, bounded operation without changing existing guest or registration semantics.

### Exact files to modify

* `ai-interview-backend/src/config/env.ts` – add Turnstile settings and production validation.
* `ai-interview-backend/src/modules/auth/turnstile.service.ts` – new Siteverify client with timeout, response schema validation, hostname/action checks, and fail-closed errors.
* `ai-interview-backend/src/modules/auth/auth.routes.ts` – add `turnstileToken` to request schemas and invoke verification before `createGuest()`/`register()`.
* `ai-interview-backend/src/lib/errors.ts` – add a stable bot-verification error if existing error taxonomy requires it.
* `ai-interview-backend/.env.example` – document server and action settings.
* Frontend request/widget files identified during implementation, likely `ai-interview-frontend/src/lib/apiClient.ts` and the auth/guest UI components; preserve current API flow and add only token collection/submission.
* New tests: `ai-interview-backend/tests/turnstile.test.ts`, auth regression additions in `ai-interview-backend/tests/auth.test.ts`.

### Cloudflare setup

* Create a Turnstile widget for each production/staging hostname or configure an exact hostname allowlist.
* Record the public site key for the frontend and keep the secret key only in Render backend secrets.
* Configure route actions, for example `guest_create` and `register`, and require exact action matching.
* Configure allowed hostnames for production, staging, and local development only as needed.
* Use Siteverify server-to-server with the token, secret, and optionally the verified canonical IP as `remoteip`.
* Treat missing, expired, reused, invalid, malformed, hostname-mismatched, action-mismatched, timeout, and Siteverify network failures as rejection.

### Environment variables

* `TURNSTILE_SECRET_KEY` – Render backend secret.
* `TURNSTILE_SITE_KEY` – frontend environment value; never use it as the server secret.
* `TURNSTILE_ALLOWED_HOSTNAMES` – exact comma-separated list.
* `TURNSTILE_GUEST_ACTION=guest_create`.
* `TURNSTILE_REGISTER_ACTION=register`.
* `TURNSTILE_VERIFY_TIMEOUT_MS` – bounded timeout.

### Compatibility and tests

* Preserve `POST /auth/guest` response status/body and token issuance on success.
* Preserve guest upgrade: authenticated guest plus valid Turnstile upgrades the same MongoDB user.
* Unauthenticated registration still creates a new account only after verification.
* Test missing, invalid, expired, wrong action, wrong hostname, malformed response, Siteverify timeout/error, and valid tokens.
* Test that Siteverify is called before account creation and that failed verification leaves no user document.
* Test duplicate email behavior and existing refresh-token behavior remain unchanged.

### Rollback

* Keep the previous backend revision available.
* If Turnstile has an outage, do not bypass verification globally. Use a controlled Cloudflare/Render feature flag only for a time-bounded emergency if approved, with guest creation disabled or tightly restricted.
* Roll back frontend widget deployment and backend revision together if request schema compatibility fails.

## Phase 4 – Shared provider-spend authorization and budgets

**Purpose:** Ensure every billable provider call is authorized by an atomic, shared budget before outbound network activity.

### Exact files to modify

* `ai-interview-backend/src/modules/billing/spend.service.ts` – new budget reservation/release service.
* `ai-interview-backend/src/modules/billing/spend.types.ts` – units, operation types, reservation states.
* `ai-interview-backend/src/lib/kv.ts` – atomic Redis reservation/release primitives.
* `ai-interview-backend/src/config/env.ts` – budget and kill-switch settings.
* `ai-interview-backend/src/modules/ai/llmClient.ts` – reserve before each outbound OpenRouter attempt; settle actual usage afterward.
* `ai-interview-backend/src/modules/images/images.service.ts` – reserve image operation before OpenRouter call.
* `ai-interview-backend/src/modules/voice/voice.service.ts` and `src/modules/voice/tts.ts` – reserve TTS characters/attempt before ElevenLabs calls and settle retries.
* `ai-interview-backend/src/modules/voice/voice.routes.ts` – enforce voice-test budget before real synthesis.
* `ai-interview-backend/src/modules/evaluation/evaluation.service.ts` – pass budget context for evaluation calls; do not create a second bypass path.
* `ai-interview-backend/src/modules/usage/usage.service.ts` – retain logging and add reconciliation metadata only; it must not be the gate.
* New tests: `ai-interview-backend/tests/spend.test.ts`, `ai-interview-backend/tests/provider-budget-regression.test.ts`.

### Redis data model

* Daily budget keys with UTC or configured policy day, for example `ai3:spend:v1:global:<day>`, `...:user:<id>:<day>`, `...:guest:<trusted-subject>:<day>`, and operation-specific keys.
* Reservation keys with short TTL, for example `ai3:spend:v1:reservation:<id>`, to recover abandoned reservations.
* Use atomic Lua/transaction logic to check limits and increment reservations together.
* Store only keyed identifiers/digests and numeric usage; do not store provider secrets or raw sensitive request content.
* Decide and document whether limits are measured in provider tokens, estimated cost units, ElevenLabs characters, calls, or a combination. Use conservative maximum reservations.

### Required budget controls

* Global daily budget and kill switch.
* Guest and registered-user daily budgets.
* Per-operation budgets for interview LLM, evaluation, avatar, TTS, voice test, and any future STT.
* Per-call token/character/image limits.
* Concurrent in-flight provider-call limit.
* Retry/repair accounting: reserve the maximum permitted attempts or reserve each attempt before calling.
* Fail closed when reservation storage is unavailable or the budget is exhausted.

### Tests

* Provider mock proves no outbound call occurs when reservation fails.
* Concurrent requests cannot exceed global, guest, user, or operation budgets.
* Retry and schema-repair attempts consume budget.
* Evaluation, avatar, TTS, voice-test, and future STT paths all require authorization.
* Rotating forwarded headers and creating many guest accounts cannot exceed global/trusted-subject budgets.
* Reservation TTL recovery and safe release work after process crash or timeout.
* Usage logs reconcile actual calls without becoming the enforcement path.

### Rollback

* Deploy in shadow mode first: calculate reservations and metrics without blocking, except the emergency kill switch.
* Enable enforcement per operation, starting with voice-test/avatar, then TTS, then live/evaluation LLM.
* If false positives occur, disable only the affected operation gate while retaining global emergency shutdown and existing per-account limits.
* Never roll back to an unbounded provider path during a billing incident; disable the affected billable feature instead.

## Phase 5 – Cross-instance TTS deduplication and final hardening

### Exact files to modify

* `ai-interview-backend/src/modules/voice/voice.service.ts` – replace or augment process-local in-flight coordination with shared short-lived Redis locks/results where safe.
* `ai-interview-backend/src/lib/kv.ts` – shared lock/result primitives if not already present.
* `ai-interview-backend/src/config/env.ts` – cache/lock TTL settings.
* New tests: `ai-interview-backend/tests/tts-distributed.test.ts`.

### Behavior

* Preserve the existing private audio response and cache headers.
* Use a safe distributed lock keyed by message/provider/model/voice; only the lock holder calls ElevenLabs.
* Store short-lived audio or a completion marker only if size, privacy, TTL, and Redis memory limits are acceptable; otherwise use lock-only deduplication.
* Lock expiry must permit recovery after crashed instances and must not authorize a second call while the first is still valid.

### Rollback

Disable distributed cache/deduplication while keeping spend reservation active. A cache rollback may increase calls but must not remove provider budgets.

## Phase 6 – Production rollout and verification

### Order

1. Phase 0 topology/cost baseline.
2. Phase 1 canonical IP in staging.
3. Phase 2 shared Redis and fail-closed controls.
4. Phase 3 Turnstile in staging, then production.
5. Phase 4 spend reservations in shadow mode, then staged enforcement.
6. Phase 5 distributed TTS deduplication if required.
7. Production canary, then full rollout.

### Render configuration

* Add `REDIS_URL` from the shared Render Key Value service to every backend instance.
* Add proxy mode/CIDR variables after Phase 0 confirms the current Cloudflare ranges and ingress contract.
* Add Turnstile secret/action/hostname variables to backend service secrets.
* Add the public Turnstile site key and API base configuration to the frontend service.
* Add budget, kill-switch, and `REQUIRE_SHARED_RATE_LIMIT_STORE=true` variables.
* Ensure secrets are not committed to `.env.example`, logs, client bundles, or error responses.
* Deploy backend and frontend with compatible versions; verify health checks and startup readiness.

### Verification gates

* Forwarded-header spoofing cannot change canonical identity.
* Guest quota remains shared across fresh accounts from one trusted network.
* Guest/register reject invalid or unavailable Turnstile verification.
* Redis outage blocks sensitive operations instead of allowing them.
* Two instances share rate limits, reservations, and provider budgets.
* No billable provider call occurs without a successful reservation.
* Existing auth, guest upgrade, interview, evaluation, voice, image, proctoring, and realtime regression suites pass.

## Security regression test matrix

| Test | Expected result |
|---|---|
| Rotating `X-Forwarded-For` | Canonical identity unchanged or request rejected; no quota reset. |
| Caller-supplied `CF-Connecting-IP` from untrusted peer | Ignored/rejected. |
| Trusted Cloudflare request | Correct client IP resolved. |
| Direct Render/origin request | Follows explicit policy; never silently trusted. |
| Redis missing/unavailable | Startup or sensitive operations fail closed. |
| Two instances, one Redis | One shared rate/budget counter. |
| Fresh guests from same trusted network | Shared network quota remains enforced. |
| Invalid Turnstile | No user created; stable rejection. |
| Siteverify timeout/error | Fail closed; no account creation. |
| Guest registration upgrade | Same user ID/history preserved. |
| Budget exhausted | No provider request issued. |
| Provider retry/repair | Every attempt is budgeted. |
| Voice test/avatar/TTS/evaluation | Each has an enforceable budget. |
| Existing authentication tests | Pass without JWT/refresh-flow rewrite. |

## Rollback principles

* Roll back one phase at a time using the previous immutable backend/frontend deployment.
* Keep database and Redis changes backward-compatible until the rollout is complete.
* Do not delete quota, usage, reservation, or Redis keys during rollback; allow TTL expiry and preserve reconciliation.
* Never roll back to `trust proxy = true`, arbitrary forwarded-header trust, fail-open provider limits, or production MemoryKV.
* During an active spending incident, use the provider kill switch and disable billable operations while preserving read-only/authenticated history access.
* After rollback, verify no provider calls occur outside the remaining enforced controls and record the incident/time window.

## Completion criteria

Implementation is complete only when all phases' tests pass, production ingress and Render configuration are verified, Turnstile failures fail closed, shared Redis is mandatory, spend reservations cover every listed provider path, rollback has been rehearsed, and evidence shows forwarded-IP rotation no longer resets limits. Until then, report the Critical findings as open.
