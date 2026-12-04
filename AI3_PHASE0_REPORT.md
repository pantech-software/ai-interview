# AI3 Phase 0 Report – Ingress, Proxy, Redis, and Provider Baseline

**Date:** 2026-12-04
**Scope:** Phase 0 only. The complete `AI3_IMPLEMENTATION_PLAN.md` and `AI3_SECURITY_AUDIT.md` were read before inspection.
**Change status:** No application code, database, Redis data, Render settings, Cloudflare settings, environment variables, or deployments were modified.

## Executive summary

Phase 0 establishes the following evidence-backed conclusions:

* The repository contains no Render manifest, Cloudflare configuration, deployment workflow, production hostname, or production environment snapshot.
* The only checked-in deployment infrastructure is local Docker Compose: MongoDB and Redis on localhost.
* The active local backend `.env` is development-mode (`NODE_ENV=development`) and points Redis at `localhost:6379`; it is not evidence of production readiness.
* The backend code sets `trust proxy = 1`, but there is no code or deployment evidence proving the trusted hop count, trusted proxy CIDRs, Cloudflare-only origin access, or a direct-origin restriction.
* The actual Cloudflare → Render request path and whether the Render public URL is directly reachable cannot be verified from this workspace because no production hostname, Render account/session, Cloudflare zone/session, or deployment manifest is available.
* The code inventory confirms OpenRouter and ElevenLabs billable paths, retry multipliers, current request/account limits, and the absence of a hard shared spend budget.
* Phase 0 is **not ready to authorize Phase 1 production proxy changes** until the unknown ingress facts are obtained from Render/Cloudflare or a controlled staging deployment.

## Evidence reviewed

| Evidence | Result |
|---|---|
| `AI3_IMPLEMENTATION_PLAN.md` | Complete Phase 0 scope, exit criteria, and constraints read. |
| `AI3_SECURITY_AUDIT.md` | Complete confirmed findings and recommendations read. |
| `ai-interview-backend/src` | Proxy setting, IP uses, Redis/KV, auth/quota, provider paths inspected. |
| `ai-interview-backend/.env` | Read for configuration presence/status only; secrets were not copied into this report. |
| `ai-interview-backend/.env.example` | Production-intended variables and defaults reviewed. |
| `docker-compose.yml` | Local MongoDB replica-set and Redis topology reviewed. |
| `ARCHITECTURE.md`, `PROCTORING.md` | Provider operations, API routes, local architecture, and limits reviewed. |
| Git tracked deployment files | Only `docker-compose.yml` matched deployment/infrastructure inventory. |
| Git remote | Repository is `github.com/pantech-software/ai-interview`; no deployment topology is encoded locally. |

## 1. Ingress and proxy configuration

### Repository evidence

* `ai-interview-backend/src/app.ts:25` sets `app.set('trust proxy', 1)`.
* No application source reads `X-Forwarded-For`, `CF-Connecting-IP`, `True-Client-IP`, or `X-Real-IP` directly.
* No source code validates the immediate socket peer against Cloudflare or Render ranges.
* No source code contains an explicit proxy CIDR list, trusted proxy callback, Render service URL, Cloudflare zone, Worker, tunnel, or origin-access rule.
* No `render.yaml`, `render.yml`, Cloudflare Worker, Cloudflare Terraform, DNS configuration, deployment workflow, or Render blueprint is present in the repository.
* The only infrastructure manifest is `docker-compose.yml`, which exposes local MongoDB on host port 27018 and Redis on localhost port 6379.

### Current application request path

```text
Local developer/browser
        |
        v
Node/Express backend :4000
        |
        +--> app.set('trust proxy', 1)
        +--> Express req.ip / req.ips implicit proxy-addr parsing
        +--> global rate limiter before auth
        +--> auth/quota/media IP consumers
```

### Production architecture: evidence versus unknowns

```mermaid
flowchart LR
    C[Client] --> D{Production DNS / edge UNKNOWN}
    D --> CF[Cloudflare edge? UNKNOWN]
    CF --> R[Render load balancer? UNKNOWN]
    R --> S[Render web service? UNKNOWN]
    S --> E[Express app: trust proxy = 1]
    E --> K[Redis/Key Value: URL and sharing UNKNOWN]
    E --> M[MongoDB: URI and sharing UNKNOWN]
    E --> OR[OpenRouter]
    E --> EL[ElevenLabs]
```

```text
Observed in repository: client -> local Node/Express -> localhost Redis/MongoDB/provider APIs
Not proven for production: client -> Cloudflare -> Render edge -> Render service -> shared Redis/MongoDB
```

### Findings

1. The code assumes one trusted proxy hop, but the repository does not identify that hop.
2. A Cloudflare → Render chain may contain more than one proxy layer and may append to caller-provided forwarding headers; this is the security-sensitive fact that must be tested against the real service.
3. `CF-Connecting-IP` is not currently consumed by the app, so there is no application-level proof that it is accepted only from Cloudflare.
4. The repository does not prove that direct `*.onrender.com` access is disabled or that only a Cloudflare custom hostname reaches the service.
5. The repository does not prove whether Cloudflare Workers, tunnels, origin rules, or another proxy are in the path.

## 2. Cloudflare → Render request path verification

### What was verified

* The audit's cited [Render application/DDoS guidance](https://render.com/articles/how-render-handles-ddos-attacks) states that Render public traffic can traverse Cloudflare and Render load balancers and that application-level controls remain the customer's responsibility.
* [Cloudflare HTTP header documentation](https://developers.cloudflare.com/fundamentals/reference/http-headers/) states that `CF-Connecting-IP` is supplied on Cloudflare-to-origin traffic, while Worker/subrequest behavior has exceptions.
* The codebase has no deployment evidence tying this specific service to a Cloudflare zone or a specific Render service.

### What could not be verified

* The production DNS hostname and DNS record type.
* Whether DNS is proxied through Cloudflare.
* The Cloudflare edge IP observed by Render.
* The Render load-balancer IP observed by the container.
* The exact `X-Forwarded-For` order and whether Render/Cloudflare overwrite or append caller values for this service.
* Whether `CF-Connecting-IP` is present, rewritten, removed, or altered by a Worker.
* Whether the service is accessed through a Cloudflare Worker, tunnel, custom origin, or direct Render URL.
* Whether health checks use a different path or source.

### Required evidence before Phase 1

From a controlled staging deployment or authorized Render/Cloudflare access, capture a redacted request matrix containing only:

* immediate TCP peer seen by the backend;
* `X-Forwarded-For` value and number/order of entries;
* `CF-Connecting-IP` presence/value and whether it changes with a spoofed client header;
* `True-Client-IP`/`X-Real-IP` presence if any;
* Express `req.ip` and `req.ips`;
* hostname/path used by the client;
* whether the same request succeeds through the Render public URL and the Cloudflare hostname.

Do not log authorization, cookies, API keys, request bodies, or full production headers.

## 3. Direct Render public URL access

### Repository result

**Unknown.** No Render service hostname or DNS record is present in source, `.env.example`, frontend configuration, or deployment files.

### Required verification procedure

Using an authorized production/staging hostname supplied by the operator:

1. Resolve the custom hostname and Render `*.onrender.com` hostname.
2. Request `/health` through both hostnames without changing application state.
3. Compare status, TLS certificate, response headers, `CF-Ray`, `Rndr-Id`, and backend redacted peer/header diagnostics.
4. Send a benign test request with a caller-supplied `X-Forwarded-For` and `CF-Connecting-IP` through each path.
5. Confirm whether direct Render traffic bypasses Cloudflare and whether it is accepted by the application.
6. Confirm whether DNS, Render settings, Cloudflare Access, Origin Rules, Tunnel, or firewall policy blocks the direct path.

Until this is done, the production trust policy must be treated as unknown and Phase 1 must not select `cloudflare` mode solely from general vendor behavior.

## 4. Current Redis configuration and production readiness

### Local `.env` status

Read-only status inspection found:

* `NODE_ENV=development`.
* `REDIS_URL` is set to a `redis://` URL whose host is `localhost` and port is `6379`.
* `OPENROUTER_API_KEY` is present; its value was not exposed.
* `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID` are present; values were not exposed.
* `IMAGE_GENERATION_ENABLED` is not enabled in the local `.env`.

The local `.env` is not production evidence. It contains local development settings and must not be used to infer Render configuration.

### Code readiness

* `src/server.ts:11-17` calls `initKV(env.REDIS_URL)` and passes the same URL to Socket.IO's Redis adapter.
* `src/lib/kv.ts:43-82` uses Redis when configured.
* `src/lib/kv.ts:84-127,131-146` falls back to process-local `MemoryKV` when Redis is absent.
* `src/config/env.ts:164-173` deliberately ignores a localhost Redis URL when `NODE_ENV=production` or `RENDER=true`, then falls back to memory.
* `src/middleware/index.ts:119-123` fails open when KV operations throw.
* `docker-compose.yml:26-37` defines only local Redis with append-only persistence and a local health check.

### Production readiness finding

**Not production-ready for shared abuse controls based on repository evidence.** A production Redis/Render Key Value URL, shared-instance topology, Redis authentication/TLS, persistence policy, failover policy, and startup requirement are not represented in the repository or verifiable from the local environment.

### Redis facts still unknown

* Whether Render Key Value exists.
* Whether all backend instances use one Redis instance and namespace.
* Whether Redis is TLS/authenticated.
* Whether Redis persistence/backup/failover is enabled.
* Whether `REDIS_URL` is present in the Render service environment.
* Whether the backend runs one or multiple instances.
* Whether Redis outage alerts exist.
* Whether current rate-limit keys are shared in production.

## 5. Billable operation inventory

### OpenRouter

| Operation | Code path | Billable trigger | Current protection |
|---|---|---|---|
| `plan` | `src/modules/engine/planner.ts:20-60` | Dynamic job/technical/general interview start; fixed-topic types skip planning. | Start/auth/global/per-account controls; no spend gate. |
| `opening` | `src/modules/engine/generator.ts:46-66`; called by `orchestrator.ts:159-183` | First interviewer greeting/question. | Start route limiter; no spend gate. |
| `respond` | `src/modules/engine/responder.ts:58-88`; `orchestrator.ts:472-498` | One model call per submitted answer, including analysis and reply. | Answer limiter; no spend gate. |
| `turn` | `src/modules/engine/generator.ts:68-84`; `orchestrator.ts:533-555` | Additional regeneration when deterministic policy overrides model reply. | Answer limiter; no spend gate. |
| `closing` | `src/modules/engine/generator.ts:86-100`; `orchestrator.ts:528-531` | Closing response after a close decision. | Answer limiter; no spend gate. |
| `evaluate` | `src/modules/evaluation/evaluation.service.ts:69-214` | Background or explicit final evaluation. | Auth/global route controls; no evaluation-specific limiter/spend gate. |
| `avatar` | `src/modules/images/images.service.ts:35-53,106-148`; route `images.routes.ts:19-22` | Optional OpenRouter image generation when enabled. | Per-account 5 per 10 minutes; no spend gate. |

### ElevenLabs

| Operation | Code path | Billable trigger | Current protection |
|---|---|---|---|
| `speech` | `src/modules/voice/voice.service.ts:66-156` and `tts.ts:154-181` | TTS for a stored interviewer message. | Per-account TTS limiter; in-memory cache only; no character budget. |
| `voice_test` | `src/modules/voice/voice.service.ts:247-322`; route `voice.routes.ts:46-49` | Settings voice test performs fixed-text synthesis. | Per-account 5/min; no global spend cap. |
| read checks | `src/modules/voice/voice.service.ts:256-297` | Subscription, voice, and model reads during voice test. | Same route limiter; usually non-synthesis API calls. |

Server STT is currently not configured by the env schema; `POST /voice/transcribe` returns `STT_NOT_CONFIGURED` unless a provider is injected/configured. No current STT billable path was found.

### Non-billable or indirect paths

* `recordUsage()` writes `UsageLog` but never blocks provider calls: `src/modules/usage/usage.service.ts:22-33`.
* TTS cache hits avoid a new provider call only within one process: `src/modules/voice/voice.service.ts:14-42,81-94`.
* OpenRouter and ElevenLabs credentials remain server-side; the frontend does not receive provider keys.

## 6. Retry multipliers and usage limits

### OpenRouter retry/repair behavior

* `LLM_MAX_RETRIES` is configured as `2` in the local `.env` and defaulted to `2` in `src/config/env.ts:38`.
* The transport loop allows `LLM_MAX_RETRIES + 1 = 3` attempts per structured call: `src/modules/ai/llmClient.ts:145-187`.
* Default `repairAttempts` is `1`: `src/modules/ai/llmClient.ts:109`, so a default operation can make up to 2 validation rounds × 3 transport attempts = 6 outbound attempts in a worst-case invalid-output pattern.
* `respond`, `turn`, and `evaluate` set `repairAttempts: 2`: `responder.ts:63-75`, `generator.ts:70-82`, `evaluation.service.ts:133-155`. Their theoretical maximum is 3 validation rounds × 3 transport attempts = 9 outbound attempts.
* `plan`, `opening`, and `closing` use the default one repair attempt and have a theoretical maximum of 6 outbound attempts each.
* Auth/other non-retryable 4xx errors are not retried; timeout, 429, 5xx, network, and bad-response classes are retryable according to `src/modules/ai/providers/types.ts:36-48`.
* Each interview answer normally makes one `respond` call. If deterministic policy overrides the proposed action, it can make an additional `turn` or `closing` call: `src/modules/engine/orchestrator.ts:502-556`.
* Dynamic interview start uses `plan` plus `opening`; fixed-topic start skips `plan`: `src/modules/engine/planner.ts:24-31`, `orchestrator.ts:178-182`.
* Maximum configured questions are 3–20 (`src/modules/interviews/interviews.routes.ts:48-57`, `src/models/InterviewConfig.ts:22`) with defaults of 6/8/14 by duration in the architecture documentation.
* Evaluation uses `repairAttempts: 2` and can be retried after failure or explicitly requested when allowed: `evaluation.service.ts:217-244`.

Approximate successful-path logical-call baseline per interview:

* Fixed-topic: 1 opening + up to 20 answer calls + 1 evaluation = up to 22 logical calls before policy-override regenerations and retries.
* Dynamic-topic: 1 plan + 1 opening + up to 20 answer calls + 1 evaluation = up to 23 logical calls before policy-override regenerations and retries.
* These are upper-bound route-level counts, not billing estimates; actual calls depend on early close, policy overrides, evaluation eligibility, failures, and client retries.

### ElevenLabs retry behavior

* `TTS_TIMEOUT_MS` is 30,000 ms locally and by default: `src/config/env.ts:56`.
* `speechForMessage()` retries transient provider failures once: `voice.service.ts:120-145`, so one logical TTS request can make up to 2 synthesis attempts.
* Voice test calls provider read endpoints and one synthesis request; the voice-test wrapper records one attempt but provider behavior must be measured separately.
* The TTS route limiter is `RATE_LIMIT_ANSWER_MAX * 2 = 60/min` with local/default `RATE_LIMIT_ANSWER_MAX=30`: `voice.routes.ts:19`.
* Voice test is 5/min per authenticated user: `voice.routes.ts:46`.
* The TTS cache is bounded to 100 entries/64 MiB per process, not shared: `voice.service.ts:14-42`.

### Current application limits

| Control | Current value/source | Scope |
|---|---|---|
| Global API | 120 requests/60s | Normally IP because it runs before auth; spoofable. |
| Auth | 20 requests/60s | Explicit `req.ip`; protects guest/register/login. |
| Answer/start | 30 requests/60s | Authenticated user ID. |
| TTS/STT route | 60 requests/60s | Authenticated user ID; derived from answer limit. |
| Voice test | 5 requests/60s | Authenticated user ID. |
| Avatar | 5 requests/600s minimum | Authenticated user ID. |
| Signed media | 1,200 requests/60s | Explicit `req.ip`; spoofable. |
| Recording upload | 600 requests/60s | Authenticated user ID. |
| Guest interviews | 5/day default | Per guest account. |
| Guest network interviews | Same as guest limit unless configured | HMAC of IP/IPv6 /64; spoofable source. |
| Registered interviews | 10/day default | Per account. |
| Proctoring event cap | 30/min default | Per session/service logic; not provider spending. |
| LLM timeout | 30s local, 45s schema default | Per outbound attempt. |
| LLM deadline | 150s local/default | Per interview turn processing deadline. |
| TTS timeout | 30s | Per attempt. |

## 7. Phase 0 readiness checklist

### Completed from repository evidence

- [x] Read the complete implementation plan.
- [x] Read the complete security audit.
- [x] Inspected proxy setting and all listed IP consumers.
- [x] Inspected local Redis configuration and fallback behavior.
- [x] Inventoried OpenRouter and ElevenLabs operations.
- [x] Identified retry/repair multipliers and current limits.
- [x] Created an ingress architecture diagram.

### Not verifiable from this workspace

- [ ] Actual production hostname and DNS/Cloudflare proxy status.
- [ ] Actual Cloudflare → Render hop count and header rewrite behavior.
- [ ] Direct Render public URL reachability and origin restriction.
- [ ] Render service instance count and deployment environment.
- [ ] Production `REDIS_URL`, Redis sharing, TLS/auth, persistence, and failover.
- [ ] Production provider billing alerts, quotas, and kill switch.
- [ ] Production request/provider usage baselines.

### Phase 0 gate

**Status: NOT READY to authorize Phase 1 production changes.** Phase 0 can proceed to Phase 1 only after the operator supplies authorized Render/Cloudflare access or a staging hostname and captures the redacted request matrix described above. No proxy mode, trusted CIDR list, or fixed hop count should be selected from repository assumptions.

## Evidence and unknowns summary

**Evidence-backed:** local development topology, code-level `trust proxy = 1`, absence of deployment manifests, Redis fallback/fail-open behavior, provider paths, retry multipliers, and current configured/default limits.

**Unknown:** actual production ingress, Cloudflare zone/path, direct Render origin access, production instance count, production Redis, production billing controls, and actual live traffic/provider usage.

These unknowns are intentionally not inferred or marked as secure.
