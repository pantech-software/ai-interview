# AI Interview Platform — Frontend

Next.js 16 (App Router) + React 19 + TypeScript + Tailwind CSS v4 + Framer Motion + Zustand + TanStack Query + Socket.IO client.

It implements the client side of the API contract in [`../ARCHITECTURE.md`](../ARCHITECTURE.md) §3 and §5.

## Setup

```bash
cp .env.example .env.local   # point at the backend
npm install
npm run dev                  # http://localhost:3000
```

| Variable | Default |
|---|---|
| `NEXT_PUBLIC_API_URL` | `http://localhost:4000/api/v1` |
| `NEXT_PUBLIC_SOCKET_URL` | `http://localhost:4000` |

The backend must allow CORS with credentials from the frontend origin, because the refresh token is an httpOnly cookie.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Development server |
| `npm run build` / `npm start` | Production build / serve |
| `npm test` | Vitest unit and component tests |
| `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit` |

## Pages

`/` landing · `/login` · `/register` (including continue as guest) · `/dashboard` · `/interviews/new` (setup) ·
`/interviews/[id]` (live interview) · `/interviews/[id]/report` · `/history` · `/settings`

## Key rules

- **The backend writes all interview content.** The transcript renders `message.content` exactly as returned, sorted by `seq` and de-duplicated by `id` ([src/lib/transcript.ts](src/lib/transcript.ts)). The current question is the message whose `id === session.pendingQuestionMessageId`. Completion is read only from `session.status`.
- **Idempotent answers.** Each answer attempt gets one `Idempotency-Key`, reused on every retry (502 retryable, 409 `SESSION_BUSY`) and cleared only on success ([src/lib/answerSubmission.ts](src/lib/answerSubmission.ts), [src/stores/interview.ts](src/stores/interview.ts)).
- **Auth.** The access token is held in memory (Zustand). On a 401 the client refreshes once using the `rt` cookie, then retries. A silent refresh runs on app load ([src/lib/apiClient.ts](src/lib/apiClient.ts)).
- **Voice.** Input uses the browser Web Speech API ([src/hooks/useSpeechRecognition.ts](src/hooks/useSpeechRecognition.ts)). Interviewer audio is fetched from `/sessions/:id/messages/:messageId/speech`, which speaks the stored message. Playback lives in a framework-free controller ([src/lib/voicePlayback.ts](src/lib/voicePlayback.ts)) that supports interrupting and cancelling, and falls back to text if TTS fails.
- **Sockets only notify.** `session:message` and `session:updated` events are merged into the query cache, de-duplicated by id.

## Troubleshooting

If `npm test` fails with `Cannot find native binding` (npm optional-dependency bug), run
`npm i -D --no-save @rolldown/binding-win32-x64-msvc@<rolldown version>`, or delete `node_modules` and `package-lock.json` and reinstall.
