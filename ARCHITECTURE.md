# AI Interview Platform — Architecture & API Contract

A standalone, independent AI interview practice platform. It has **no dependency** on any
student portal, application-management system, university application record or external
portal database. A user can start an interview without selecting or connecting anything.

```
ainterview/
├── ARCHITECTURE.md          ← this file (single source of truth for the API contract)
├── PROCTORING.md            ← proctored interviews: detection, recording, storage, privacy, limits
├── README.md                ← installation, local development, deployment
├── docker-compose.yml       ← MongoDB (single-node replica set) + Redis for local dev
├── ai-interview-backend/    ← Node.js + Express + TypeScript + Mongoose + Redis + Socket.IO
└── ai-interview-frontend/   ← Next.js 16 + React + TypeScript + Tailwind + Framer Motion + Zustand + TanStack Query
```

Local ports: backend `http://localhost:4000`, frontend `http://localhost:3001`
(`OPENROUTER_SITE_URL=http://localhost:3001`).

---

## 1. Guiding principles

1. **The backend is the only author of interview content.** Every greeting, question,
   follow-up and closing line is produced by the backend interview engine, persisted, and
   returned. The frontend renders `message.content` verbatim and sends exactly that stored
   text to TTS (by message id — clients cannot submit arbitrary TTS text). It never
   generates, rewrites or "fills in" questions, and never decides when a session is complete.
2. **Internal analysis is separated from candidate-facing speech.** Answer analysis is stored
   in `interview_analyses` and never returned by any live-interview endpoint.
3. **LLM proposes, policy disposes.** The LLM analyses every answer and recommends the next
   action. A deterministic policy layer enforces hard constraints (question limit, time limit,
   follow-up caps, topic coverage) before the candidate-facing turn is generated.
4. **Failures never corrupt state.** A question is persisted and the question counter is
   incremented in the *same MongoDB transaction*, only after the AI succeeds. If a provider
   call fails, the candidate's answer remains persisted, the counter is untouched, and the
   client retries with the same idempotency key (or `/retry`).
5. **Fixed providers, no silent fallback.** OpenRouter (`OPENROUTER_MODEL`, default
   `google/gemini-3.8-flash`) is the only LLM provider at runtime. If it fails the request
   fails with a clear error; the platform never switches to another model or vendor.
   ElevenLabs is the only TTS provider (no other TTS service, no browser speech synthesis). Test doubles exist only inside the test suite.

---

## 2. Provider configuration (backend `.env`)

```env
OPENROUTER_API_KEY=
OPENROUTER_MODEL=google/gemini-3.8-flash
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
OPENROUTER_APP_NAME=Portalae AI Interviewer
OPENROUTER_SITE_URL=http://localhost:3001
OPENROUTER_IMAGE_MODEL=google/gemini-2.5-flash-image
IMAGE_GENERATION_ENABLED=false

ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID=
ELEVENLABS_MODEL_ID=eleven_multilingual_v2
TTS_TIMEOUT_MS=30000
```

| Use | Model / provider |
|---|---|
| Plan, greeting, answer analysis, follow-ups, closing, final evaluation | `OPENROUTER_MODEL` via OpenRouter chat completions (JSON mode, zod-validated) |
| Optional interviewer-avatar generation | `OPENROUTER_IMAGE_MODEL` via OpenRouter chat completions with `modalities: ["image","text"]`; off unless `IMAGE_GENERATION_ENABLED=true` |
| Interviewer voice | ElevenLabs `POST /v1/text-to-speech/{ELEVENLABS_VOICE_ID}?output_format=mp3_44100_128` with `{ text, model_id: ELEVENLABS_MODEL_ID }` and the key in the `xi-api-key` header. Served to the browser as `audio/mpeg` |
| Candidate speech input | Browser Web Speech API (pluggable `STTProvider` on the backend for a future server STT) |

The configured voice is always used; there is no fallback voice or provider. When
`ELEVENLABS_API_KEY` or `ELEVENLABS_VOICE_ID` is missing, `GET /voice/status` reports why,
`POST /voice/tts` returns `503 TTS_NOT_CONFIGURED`, and the interview continues in text.
401 (invalid key, missing permission, `quota_exceeded`), 402 (`paid_plan_required`), 403, 404 and
422 each get their own explanation and mark voice unavailable for 10 minutes, so a restricted voice
is not requested for every question; 429, 5xx, timeouts and network errors are retried once. The
"Retry voice" control (interview page) and the voice test always call ElevenLabs again. Each
`/voice/tts` response carries `X-TTS-Latency-Ms`, `X-TTS-Cache` and `Server-Timing` headers, and
every provider call is logged (`tts synthesized`) and recorded in `UsageLog` with its latency.

`POST /voice/test` (any signed-in user, 5/min) checks the key (plan, quota), voice access and
model through the ElevenLabs read endpoints, synthesises a fixed sentence and returns the
diagnostics plus base64 audio, which Settings → Voice → "Test voice" plays.

`npm run verify:tts` (backend) does the same checks from the CLI, synthesises sample lines,
validates the MP3 and plays it to completion in headless Chrome/Edge.
`npm run verify:tts -- --list-voices` lists the voices the account can see.

`npm run verify:providers` (backend) makes one real call to each configured provider and
prints the result. Integration is considered verified only after it passes.

---

## 3. Backend architecture

```
src/
├── config/env.ts                 zod-validated environment
├── app.ts / server.ts            express app factory / bootstrap (HTTP + Socket.IO)
├── lib/                          logger (pino), errors (AppError), db, kv (Redis | memory)
├── middleware/                   requestId, auth, validate (zod), rateLimit, errorHandler
├── models/                       Mongoose models (one per collection, see §6)
├── modules/
│   ├── auth/                     register / login / guest / refresh (rotation + reuse detection) / logout
│   ├── users/                    profile, preferences, stats
│   ├── interviews/               setup (configs), sessions API
│   ├── ai/                       LLMProvider interface, OpenRouter provider,
│   │                             LLM client (timeout, retry, JSON schema validation, usage)
│   ├── engine/                   interview engine:
│   │   ├── catalog.ts            interview types, required topic plans, difficulties, languages
│   │   ├── planner.ts            topic coverage plan (fixed for admission/visa, LLM otherwise)
│   │   ├── analyzer.ts           answer analysis (internal)
│   │   ├── policy.ts             deterministic adaptive follow-up / next-topic decisions
│   │   ├── generator.ts          candidate-facing interviewer turn generation
│   │   ├── repetition.ts         repeated-question detection
│   │   ├── context.ts            builds the LLM context from persisted state
│   │   └── orchestrator.ts       start / submitAnswer / complete — the only entry points
│   ├── evaluation/               final evaluation + report generation
│   ├── voice/                    TTSProvider (ElevenLabs), STTProvider (browser placeholder)
│   ├── images/                   optional avatar generation (OpenRouter image model)
│   ├── usage/                    usage logging + summaries
│   └── settings/                 system_settings access with caching
└── realtime/socket.ts            Socket.IO auth, room membership, event emitters
```

### 3.1 Interview turn pipeline

```
POST /interviews/sessions/:id/answer  (Idempotency-Key)
  ├─ 1. auth + ownership + zod validation + rate limit
  ├─ 2. idempotency check (same key + same body → stored result; resume if reply failed)
  ├─ 3. acquire turn lock (atomic findOneAndUpdate: status=in_progress,
  │     pendingQuestionMessageId=questionMessageId, lock free/expired)
  ├─ 4. persist candidate answer (transaction: allocate seq, insert message)
  ├─ 5. analyzer   → AnswerAnalysis (LLM, JSON schema)                      [internal]
  ├─ 6. policy     → Decision (deterministic, uses the analysis recommendation)
  ├─ 7. generator  → candidate-facing turn (LLM, JSON schema) + repetition check
  │                  (one regenerate with feedback if repetitive)
  ├─ 8. COMMIT (transaction): insert analysis (incl. the structured turn record),
  │     insert interviewer message, questionCount += 1 (filter questionCount < max),
  │     update coverage, set pending question or complete session, release lock
  └─ 9. emit socket events, return authoritative messages

On any failure in 5–8: lock released, answer stays persisted with replyState "awaiting_reply",
counter unchanged → 502 { retryable: true }. Retrying the same key resumes from step 5.
```

### 3.2 Structured turn record (persisted per answer in `interview_analyses.turn`)

```json
{
  "analysis": {
    "relevance": 85, "completeness": 70, "clarity": 80,
    "missingInformation": ["Specific career goal"],
    "needsFollowUp": true
  },
  "decision": "follow_up",            // follow_up | next_topic | clarify | close
  "topic": "career_goals",            // topic id the response addresses (null on close)
  "response": "Can you explain how this course supports your career goal?",
  "isComplete": false
}
```

`response` is byte-identical to the persisted interviewer message `content`, to what the API
returns, to what the UI displays, and to the text sent to ElevenLabs TTS.

### 3.3 Adaptive policy (deterministic)

| Condition | Result |
|---|---|
| candidate asks to stop | close (`ended_early`) |
| candidate asks for clarification (max 1 per question) | rephrase same question; does not consume a question |
| `questionCount >= maxQuestions` | close |
| remaining time < 45 s | close |
| LLM recommends follow_up and follow-ups on topic < `maxFollowUpsPerTopic` (2) | follow_up |
| LLM recommends follow_up but cap reached / 2 consecutive non-answers | next topic |
| move on and pending topics remain | next topic (LLM suggestion if valid, else highest priority) |
| no pending topics remain | close |

Follow-ups count toward `maxQuestions`. Difficulty level (1–4) starts from the configured
difficulty and adjusts ±1 per analysis recommendation, clamped to base ± 1.

### 3.4 Topic plans

* **University admission** (fixed topics, order adaptable by the AI): personal introduction,
  academic background, course motivation, subject understanding, university selection,
  country selection, career goals, financial preparedness.
* **Visa interview** (fixed topics): purpose of travel, study/work plans, academic or
  professional background, financial support, ties to home country, post-completion plans.
* **Job, technical, general:** topic plan generated by the LLM from subject, role,
  organisation and background.

Default question limit by duration: 10 min → 6, 15 min → 8, 30 min → 14 (override 3–20).

### 3.5 LLM calls (all structured JSON, zod-validated)

| Operation | Output |
|---|---|
| `plan` | `{ topics: [{ title, description, priority, targetQuestions }] }` (job/technical/general only) |
| `opening` | `{ message, question }`: greeting plus the first question |
| `analyze` | `{ understanding, candidateIntent, quality, scores{relevance,completeness,clarity,depth,accuracy} (0–100), keyPointsCovered[], missingInformation[], misconceptions[], contradictions[], recommendation{action, followUpFocus, nextTopicId, difficultyAdjustment, rationale} }` |
| `turn` | `{ message, question }`: brief acknowledgement plus exactly one question |
| `closing` | `{ message }` |
| `evaluate` | dimension scores with evidence, strengths, weaknesses, missing info, per-question feedback, recommendations, practice topics |

Invalid JSON or schema failure → one repair attempt with the validation error. Transport
failure (timeout / 429 / 5xx / network) → up to `LLM_MAX_RETRIES` retries with exponential
backoff + jitter, against the **same** model. Auth / 4xx errors are not retried.

---

## 4. REST API contract (`/api/v1`)

All responses are JSON unless noted. Errors: `{ error: { code, message, details?, retryable? }, requestId }`.
Auth: `Authorization: Bearer <accessToken>`. Refresh token: httpOnly cookie `rt`
(path `/api/v1/auth`). Access tokens expire in 15 minutes, refresh tokens in 7 days, rotated
on every use with reuse detection (reuse revokes the whole token family).

### Auth
| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/auth/register` | `{ name, email, password }` | `201 { user, accessToken }` (upgrades the guest account when a guest bearer token is sent) |
| POST | `/auth/login` | `{ email, password }` | `{ user, accessToken }` |
| POST | `/auth/guest` | `{}` | `201 { user, accessToken }` |
| POST | `/auth/refresh` | cookie | `{ user, accessToken }` |
| POST | `/auth/logout` | cookie | `204` |

### Users
| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/users/me` | | `{ user }` |
| PATCH | `/users/me` | `{ name?, preferences? }` | `{ user }` |
| POST | `/users/me/password` | `{ currentPassword, newPassword }` | `204` |
| GET | `/users/me/stats` | | `{ stats }` |
| DELETE | `/users/me` | | `204` |

```
user = { id, name, email|null, isGuest, hasAvatar,
         preferences: { language: 'en'|'bn'|'hi', inputMode: 'text'|'voice', autoPlayVoice, voiceId|null },
         createdAt }
stats = { totalInterviews, completed, inProgress, endedEarly, evaluated, averageScore|null,
          bestScore|null, byType: [{ interviewType, count, averageScore|null }], recent: session[] }
```

### Interviews: options & setup
| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/interviews/options` | | `{ options }` |
| POST | `/interviews/setup` | `ConfigInput` | `201 { config }` |
| GET | `/interviews/setup` | | `{ configs }` (saved setups, newest first) |
| GET | `/interviews/setup/:id` | | `{ config }` |
| DELETE | `/interviews/setup/:id` | | `204` |

```
options = {
  types: [{ value, label, description, subjectLabel, subjectPlaceholder,
            organizationLabel, roleLabel }],
  difficulties: [{ value, label }], languages: [{ value, label }],
  modes: [{ value: 'voice'|'text', label }], durations: [10, 15, 30],
  defaultMaxQuestions: { "10": 6, "15": 8, "30": 14 }, questionLimit: { min: 3, max: 20 }
}
ConfigInput = {
  interviewType: 'university_admission'|'job'|'technical'|'visa'|'general',
  subject: string (2–200),               // e.g. "Computer Science", "Backend Engineering"
  targetOrganization?: string (≤200),    // target university or company
  role?: string (≤200),                  // course or job role
  difficulty: 'beginner'|'intermediate'|'advanced',
  language: 'en'|'bn'|'hi',
  mode: 'voice'|'text',
  durationMinutes: 10|15|30,
  maxQuestions?: 3–20,                   // default from duration
  background?: string (≤4000),
  title?: string (≤120)
}
config = { id, ...ConfigInput (all fields resolved), createdAt }
```

### Interviews: sessions
| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/interviews/sessions` | `{ configId }` or `{ config: ConfigInput }` | `201 { session }` |
| GET | `/interviews/sessions?status=&page=&limit=` | | `{ items: session[], total, page, limit }` |
| GET | `/interviews/sessions/:id` | | `{ session, messages }` |
| POST | `/interviews/sessions/:id/start` | header `Idempotency-Key` | `{ session, messages }` (idempotent: repeated calls never create a second greeting) |
| POST | `/interviews/sessions/:id/answer` | header `Idempotency-Key`; `{ questionMessageId, content, inputMode }` | `{ session, answer, interviewerMessage, completed }` |
| POST | `/interviews/sessions/:id/retry` | | same as `/answer` — resumes a pending answer after a provider failure |
| POST | `/interviews/sessions/:id/complete` | `{ reason? }` | `{ session, messages }` (candidate ends the interview) |
| POST | `/interviews/sessions/:id/evaluate` | | `202 { session }` |
| GET | `/interviews/sessions/:id/report` | | `{ report }` · `202 { status }` while pending/running · `409` when not evaluable |

Answer error codes: `SESSION_BUSY` (409, retryable), `QUESTION_MISMATCH` (409),
`SESSION_NOT_ACTIVE` (409), `ANSWER_PENDING` (409, retryable), `AI_PROVIDER_ERROR` (502, retryable),
`AI_OUTPUT_INVALID` (502, retryable), `IDEMPOTENCY_KEY_REUSED` (422), `IDEMPOTENCY_KEY_REQUIRED` (400).

```
session = {
  id, status: 'created'|'in_progress'|'completed'|'ended_early'|'abandoned',
  evaluationStatus: 'none'|'pending'|'running'|'completed'|'failed'|'skipped',
  endReason|null, config: ConfigSnapshot, questionCount, maxQuestions, durationMinutes,
  currentTopicId|null, messageCount, startedAt, endsAt, completedAt,
  pendingQuestionMessageId|null, processing: boolean,
  coverage: [{ id, title, status: 'pending'|'in_progress'|'covered'|'skipped' }],
  overallScore: number|null, createdAt, updatedAt
}
message = {
  id, sessionId, seq, role: 'interviewer'|'candidate',
  kind: 'question'|'follow_up'|'closing'|'answer',
  content, questionNumber: number|null, topicId: string|null,
  inputMode: 'text'|'voice'|null, createdAt
}
report = {
  id, sessionId, overallScore, isPartial,
  dimensions: { communication, relevance, completeness, subjectUnderstanding, criticalThinking }
              // each { score: 0-100, comment, evidence: string[] }
  summary, strengths[], weaknesses[], missingInformation[],
  questionFeedback: [{ questionMessageId, questionNumber, question, answer, answerSummary, score, feedback, idealAnswerPoints[] }],
  recommendations: [{ title, detail, priority: 'high'|'medium'|'low' }],
  practiceTopics: string[],
  model, createdAt
}
```

### Voice
| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/voice/status` | | `{ tts: { available, provider: 'elevenlabs', model, voice, reason|null }, stt: { provider: 'browser', serverAvailable: false } }` |
| POST | `/voice/tts` | `{ sessionId, messageId }` | `audio/mpeg` — speech for the **stored** interviewer message (cached per message+voice) · `503 TTS_NOT_CONFIGURED` / `503 TTS_UNAVAILABLE` |
| POST | `/voice/test` | | `{ ok, provider: 'elevenlabs', model, voice, checks: [{ name, ok, detail }], reason, audio: { base64, contentType, bytes, latencyMs } \| null }` — real ElevenLabs test with fixed text (5/min) |
| POST | `/voice/transcribe` | | `501 STT_NOT_CONFIGURED` until a server STT provider is configured (the browser Web Speech API is used) |

### Images (optional)
| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/images/status` | | `{ enabled, model }` |
| POST | `/images/avatar` | `{ style?: string (≤200) }` | `201 { hasAvatar: true }` · `503 IMAGE_GENERATION_DISABLED` · `502 AI_PROVIDER_ERROR` |
| GET | `/images/avatar` | | image bytes of the user's generated interviewer avatar · `404` |
| DELETE | `/images/avatar` | | `204` |

### Usage
| GET | `/usage` | | `{ usage: { totals: { calls, failures, promptTokens, completionTokens, totalTokens, ttsCharacters, images }, byOperation: [...] } }` |

### Proctoring
How it works, thresholds and limitations: [PROCTORING.md](PROCTORING.md). Candidate routes act only
on the caller's own session (`404` otherwise). The server assigns severity from the alert type.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/proctoring/config` | | `{ config: { mode, consentVersion, retentionDays, disclosures[] } }` |
| GET | `/proctoring/sessions/:id` | | own status only: `{ proctoring: { proctored, consent, counts, segments[] } }` (no media) |
| POST | `/proctoring/sessions/:id/consent` | `{ accepted: true, consentVersion }` | `201 { consent: { acceptedAt, version } }` |
| POST | `/proctoring/sessions/:id/client` | `{ faceModel?, objectModel? }` | `204` (models loaded on the device) |
| POST | `/proctoring/sessions/:id/segments` | `{ mimeType, startedAt, width?, height?, hasAudio }` | `201 { segment: { id, index, status } }`; `409 RECORDING_NOT_ACTIVE` unless the interview is in progress |
| PUT | `/proctoring/sessions/:id/segments/:segmentId/chunks/:seq` | raw bytes; `X-Chunk-End-Offset-Ms` | `201` / `200` duplicate (idempotent by SHA-256); `409` different bytes; `413` |
| POST | `/proctoring/sessions/:id/segments/:segmentId/complete` | `{ expectedChunks, durationMs?, endedAt?, reason? }` | `{ segment }`; assembly and ffmpeg remux run in the background |
| POST | `/proctoring/sessions/:id/events` | `{ clientEventId, type, startedAt, endedAt?, durationMs?, confidence?, details?, segmentId?, videoOffsetMs? }` | `201` new / `200` same episode updated: `{ event, escalation }`; `429` rate cap |
| PUT | `/proctoring/sessions/:id/events/:clientEventId/snapshot` | JPEG bytes; `X-Captured-At` | `201` (one per alert, never overwritten) |
| GET | `/proctoring/media/:token` | | signed short-lived media stream with HTTP Range (`206`), no bearer token; `401 MEDIA_TOKEN_INVALID`; `410` deleted |

`POST /interviews/sessions` accepts `config.proctored` (applied through `PROCTORING_MODE`).
`POST /interviews/sessions/:id/start` returns `409 PROCTORING_CONSENT_REQUIRED` for a proctored
session without consent.

Review: `reviewer` or `admin`. The role is checked in the database on every request, and every
access is logged.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/review/sessions` | query `q, from, to, status=finished\|all, severity, reviewStatus, page, limit` | `{ total, page, limit, items[] }` |
| GET | `/review/sessions/:id` | | session, candidate, segments (no storage keys), events, notes, access log |
| POST | `/review/sessions/:id/media` | | `{ expiresAt, segments[{ id, url, ... }], snapshots: { [eventId]: url } }`, signed URLs valid `RECORDING_SIGNED_URL_TTL_SECONDS` |
| PATCH | `/review/sessions/:id` | `{ reviewStatus: pending\|in_review\|reviewed }` | |
| POST | `/review/sessions/:id/notes` | `{ text, eventId? }` | `201 { note }` |
| GET | `/review/sessions/:id/export` | query `format=json\|csv` | file download (includes the human-review disclaimer) |
| PATCH | `/review/events/:eventId` | `{ status: pending\|reviewed\|confirmed\|dismissed, note? }` | `{ event }` with review history |
| DELETE | `/review/sessions/:id/media` | | admin only; `204` |
| GET | `/admin/users` | query `q` | admin only: `{ users }` (registered accounts, max 50) |
| PATCH | `/admin/users/:userId/role` | `{ role: candidate\|reviewer\|admin }` | admin only, not your own role: `{ user }` |

### Socket.IO
Handshake `auth: { token: accessToken }`.

| Direction | Event | Payload |
|---|---|---|
| client→server | `session:join` | `{ sessionId }` → ack `{ ok, error? }` |
| client→server | `session:leave` | `{ sessionId }` |
| server→client | `session:processing` | `{ sessionId, stage: 'planning'\|'analyzing'\|'generating'\|'evaluating'\|'idle' }` |
| server→client | `session:message` | `{ sessionId, message }` |
| server→client | `session:updated` | `{ session }` |
| server→client | `report:ready` | `{ sessionId, overallScore }` |
| server→client | `report:failed` | `{ sessionId, message }` |

Sockets are a notification channel only. Answers go over REST (idempotent), and the REST
response is authoritative. The client de-duplicates messages by `id`.

---

## 5. Frontend architecture

```
src/
├── app/                        Next.js App Router
│   ├── page.tsx                landing
│   ├── (auth)/login, register, guest
│   ├── dashboard/
│   ├── interviews/new/         interview setup
│   ├── interviews/[id]/        live interview room
│   ├── interviews/[id]/report/ interview result
│   ├── history/
│   ├── review/                 proctoring review (reviewer/admin): list, [id] player + alerts, users (roles)
│   ├── profile/
│   └── settings/
├── lib/api.ts                  typed endpoint functions (mirrors §4)
├── lib/apiClient.ts            fetch client, token refresh, error mapping
├── lib/types.ts                mirrors §4 contract
├── lib/socket.ts               Socket.IO client
├── stores/                     Zustand: auth, interview UI state
├── hooks/                      TanStack Query hooks, useSpeechRecognition, useVoicePlayback, useNetworkStatus
├── lib/proctoring/             detector (MediaPipe), rules (alert episodes), recorder, upload queue (IndexedDB), controller, timeline
└── components/                 UI building blocks (interview/: avatar, waveform, transcript, controls)
```

Live interview rules:
- Transcript = messages from the server, sorted by `seq`, de-duplicated by `id`.
- The current question is the message whose `id === session.pendingQuestionMessageId`.
- The "completed" state comes only from `session.status`.
- Voice output: `POST /voice/tts` with the message id; one playback at a time; a message is
  auto-played at most once; playback stops when the candidate starts speaking, presses
  *Interrupt*, mutes, or leaves. If TTS is not configured the room shows why and stays usable in text.
- Voice input: browser `SpeechRecognition` produces a transcript the candidate can review
  and edit before submitting (submitted with `inputMode: 'voice'`).

---

## 6. Database (MongoDB collections)

| Collection | Purpose | Key indexes |
|---|---|---|
| `users` | accounts, guests, hashed refresh-token families, preferences, optional avatar image | `email` unique partial |
| `interview_configs` | saved interview setups | `userId, createdAt` |
| `interview_sessions` | owner, config snapshot, status, counters, current topic, coverage plan, turn lock, timestamps, evaluation status | `userId, createdAt`; `status` |
| `interview_messages` | every interviewer/candidate message (the session's message history, joined by `sessionId`) | `sessionId, seq` unique; `sessionId, idempotencyKey` unique partial; `replyToMessageId` unique partial |
| `interview_analyses` | internal per-answer analysis, policy decision and structured turn record | `sessionId, answerMessageId` unique |
| `interview_reports` | final evaluations | `sessionId` unique |
| `usage_logs` | every LLM / TTS / image call: tokens, characters, latency, outcome | `userId, createdAt`; `sessionId` |
| `system_settings` | runtime flags (e.g. `evaluation.allowIncomplete`) | `key` unique |
| `proctoring_sessions` | consent (version, time), client models, alert counts, review status, retention date | `sessionId` unique; `retainUntil` partial |
| `recording_segments` | one per continuous recording: mime type, chunk counts, missing chunks, status, storage key, seekable | `sessionId, index` unique; `status, lastChunkAt` |
| `recording_chunks` | uploaded chunk metadata (bytes in object storage until assembly) | `segmentId, seq` unique |
| `proctoring_events` | alerts: type, server severity, source, confidence, occurrence, segment + offset, snapshot ref, review status + history | `sessionId, clientEventId` unique; `sessionId, startedAt` |
| `proctoring_review_notes` | reviewer notes | `sessionId, createdAt` |
| `recording_access_logs` | who viewed, streamed, exported, reviewed or deleted what, and when | `sessionId, createdAt` |

Recording video and evidence snapshots are never stored in MongoDB. They live in object storage
(`RECORDING_STORAGE_DRIVER`). `users.role` is `candidate` (default), `reviewer` or `admin`.

MongoDB must run as a replica set (transactions are used for turn commits).
