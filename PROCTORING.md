# Proctored Interviews

Webcam/microphone recording with on-device computer-vision alerts, reviewed by people.
Alerts are **indicators for a human reviewer**. Nothing in the system rejects, ends or scores
an interview because of an alert. The OpenRouter (questions, evaluation) and ElevenLabs (voice)
pipelines are unchanged; proctoring runs alongside them.

API contract: [ARCHITECTURE.md §4 Proctoring](ARCHITECTURE.md#proctoring). This file covers how
it works, configuration, limits and operations.

---

## 1. Flow

1. **Setup.** `PROCTORING_MODE` decides whether the setup page shows a *Proctored* checkbox
   (`optional`, on by default), forces it (`required`) or hides it (`off`). The choice is stored
   in the session's config snapshot.
2. **Consent gate.** Before the interview room opens, the candidate sees every disclosure
   (`GET /proctoring/config`). A live camera check shows that the camera, microphone and models
   work. The candidate then ticks the consent box. Consent is stored with its version
   (`PROCTORING_CONSENT_VERSION`). A proctored session **cannot start without consent**: `POST
   /interviews/sessions/:id/start` returns `409 PROCTORING_CONSENT_REQUIRED`.
3. **Interview.** The webcam preview, a REC indicator and timer, the monitoring status and the
   current alert status sit at the top of the side panel. Alerts show as a red (RED) or amber
   (WARNING) banner with the category, time, confidence and occurrence count. The question
   flow, ElevenLabs playback and microphone work exactly as before.
4. **End.** Monitoring and recording stop when the interview completes. Queued uploads keep
   draining, and the finished card says so while anything is pending.
5. **Review.** Reviewers and admins open **Proctoring review** (`/review`) and review every alert.

## 2. Detection (browser, on-device)

Everything runs in the candidate's browser with MediaPipe Tasks Vision (`@mediapipe/tasks-vision`
1.2.3). The runtime and models are self-hosted under `/mediapipe`, so the camera image is
**never uploaded for analysis**. Only alert metadata and one evidence keyframe per alert leave
the device, together with the recording itself.

| Model | Used for |
|---|---|
| BlazeFace short-range + full-range (`FaceDetector`), merged by box overlap | face count and per-face confidence |
| `FaceLandmarker` (1 face, no blendshapes) → facial transformation matrix | head yaw and pitch only |
| `ObjectDetector` EfficientDet-Lite2 (default) or Lite0, COCO, allowlist `cell phone`, `laptop`, `tv`, `person` | phones, devices, people |

Models run on the GPU delegate when available and fall back to the CPU. Faces are checked about
4×/s and objects about 2×/s.

**Not performed:** face recognition, identity matching, biometric templates, emotion,
expression, honesty or "cheating" inference. Blendshapes are not requested. Head pose is
geometry only.

### What can and cannot be detected

| Alert | Severity | Source | Rule (all need sustained evidence; one frame never alerts) |
|---|---|---|---|
| `phone_detected` | RED | COCO `cell phone` | score ≥ 0.50 in ≥ 60 % of frames over 2.5 s |
| `multiple_faces` | RED | BlazeFace | 2+ faces each ≥ 0.60 in ≥ 70 % of frames over 2 s |
| `multiple_people` | RED | COCO `person` | 2+ persons each ≥ 0.60 in ≥ 70 % of frames over 2.5 s |
| `repeated_suspicious_object` | RED | server | 3+ phone/device alerts within 10 min → one RED escalation per window |
| `electronic_device` | WARNING | COCO `laptop` / `tv` (monitor, screen) | score ≥ 0.60 in ≥ 70 % of frames over 3 s |
| `face_missing` | WARNING | BlazeFace + COCO person | no face ≥ 0.45 for 5 s while a person is still detected |
| `left_frame` | WARNING | BlazeFace + COCO person | no face and no person for 5 s |
| `looking_away` | WARNING | FaceLandmarker pose | \|yaw\| > 35° or \|pitch\| > 28° in ≥ 80 % of frames over 8 s |
| `camera_unavailable` | WARNING | browser | the video track `ended`, or stayed `muted` for 3 s |
| `camera_permission_revoked` | WARNING | browser | the Permissions API reports `camera: denied` |

- **Tablet:** COCO has no tablet class, so tablets are **not detected and not claimed**. A tablet
  is sometimes detected as `cell phone` or `tv`, and is then reported under that label.
- **Laptop / monitor:** reported as `electronic_device` with the COCO label (`laptop`, `tv`) in
  the alert details. It is a WARNING because a laptop is often the device the candidate is using.

### Temporal validation, debounce and anti-spam

- Each alert is an **episode** (`src/lib/proctoring/rules.ts`). It starts when the rule above
  holds and ends after a clear time (1.5–3 s without a hit).
- A re-detection within the cooldown (15–30 s) **re-opens the same episode** and does not raise
  a new alert.
- A sampling gap over 3 s, such as a throttled background tab, restarts the window instead of
  extrapolating.
- The server de-duplicates by `clientEventId`: a retry or episode update modifies the same alert.
  It also caps new alerts per interview (`PROCTORING_EVENT_RATE_PER_MINUTE`).
- **Severity is decided by the server** from the alert type. The client cannot set it.
- **Evidence:** each new alert stores its start time, its position in the recording (segment +
  offset), the peak model confidence, frame counts and hit ratio, and one JPEG keyframe. For
  object alerts, the detection box is drawn on the keyframe. The keyframe is disclosed in the
  consent text.

### Calibration on real images

The thresholds were set by running the **production detector code** in headless Chrome (GPU
delegate) against real, openly licensed photos (Wikimedia Commons). The test images are not
part of the repo.

| Image | Result |
|---|---|
| one person, frontal | no alert |
| two people | `multiple_people` (0.85 / 0.71) |
| group of faces | `multiple_faces` (0.62) |
| selfie with phone | `phone_detected` (0.64). Also `face_missing`: the face was half covered by the phone and scored 0.41 |
| person scrolling a phone | `phone_detected` (0.68) |
| phone on a table, no person | `left_frame` (correct: nobody in view) |
| person at a laptop | `electronic_device` (laptop 0.74) |

Before calibration, BlazeFace short-range alone scored a clearly visible face at 0.46, which
would have produced a false `face_missing`. Adding the full-range model and setting the presence
threshold to 0.45 fixed this. EfficientDet-Lite2 found phones that Lite0 missed, so Lite2 is
the default.

### Known limitations (be honest with reviewers)

- **Small phones are missed.** A phone that is small at webcam resolution, partly hidden in a
  hand, or held below the desk is often not detected at all. Absence of a phone alert is **not**
  evidence of absence of a phone.
- **Face confidence depends on framing, lighting, distance and skin tone.** Low light, strong
  backlight or sitting far away can cause `face_missing`. Thresholds were set deliberately low to
  avoid this, so treat `face_missing` and `left_frame` with care.
- **Head pose is best-effort.** It is only computed when exactly one face is detected, and
  FaceLandmarker did not produce a pose on several real photos where BlazeFace found the face.
  `looking_away` therefore under-reports rather than over-reports. People also legitimately
  look away to think.
- **Posters, photos and screens showing faces** can count as extra faces or people.
- **Performance.** Lite2 is heavier than Lite0. On low-end devices, set
  `NEXT_PUBLIC_PROCTORING_OBJECT_MODEL=efficientdet_lite0`. Detection pauses while the tab is in
  the background (browsers throttle it). This is a sampling gap, not an alert.
- The environment can be manipulated (virtual cameras, a second person out of view). Proctoring
  raises the cost of cheating. It does not prove or disprove it.

## 3. Recording

- `MediaRecorder` records camera + microphone (VP8/Opus WebM, or MP4 where the browser cannot record WebM; 600 kbps
  video, 64 kbps audio). It starts only **after consent and once the interview is in progress**.
- The recording is split into **segments**. A new segment starts after a camera reconnect or a
  page reload. Each segment is cut into **4-second chunks**.
- Every chunk is **written to IndexedDB first**, then uploaded by a persistent queue:
  - media and events go in separate lanes, so a large video backlog never delays alerts;
  - failed uploads retry with exponential backoff (up to 30 s), and immediately when the browser
    comes back online.
  - A 4xx response other than 401, 408 or 429 is dropped. A 401 waits for re-login.
- **Browser closed / crash:**
  - queued chunks stay in IndexedDB and upload on the next visit to any page that loads the
    controller;
  - open segments are recorded in localStorage and are completed on the next visit;
  - if the candidate never returns, the server finalizes the segment after
    `RECORDING_STALE_SEGMENT_MINUTES` with whatever arrived (status `partial`).
- **Server side** (`recording.service.ts`):
  - chunks are idempotent by `(segment, seq)` plus their SHA-256. A retry with the same bytes is
    accepted; different bytes for the same `seq` get a 409.
  - On completion, the chunks are concatenated in order and **remuxed with ffmpeg** (`-c copy`,
    no re-encode). This writes the cues and index that browsers need to seek in WebM.
  - The result is stored as one object per segment, and chunk objects are purged when the
    segment is complete and gap-free.
  - Missing chunks mark the segment `partial`. If a missing chunk arrives later, the segment is
    re-assembled.
- MongoDB stores **metadata only**. The video bytes and snapshots live in object storage.

## 4. Storage configuration

| Variable | Default | Notes |
|---|---|---|
| `RECORDING_STORAGE_DRIVER` | `local` | `local` or `s3` |
| `RECORDING_LOCAL_DIR` | `./storage/recordings` | private directory, never served statically (git-ignored) |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, `S3_KEY_PREFIX` | | any S3-compatible store (AWS, R2, MinIO, Wasabi). Empty keys = default AWS credential chain |
| `MEDIA_SIGNING_SECRET` | — | **required in production** (32+ chars). HMAC key for reviewer media links |
| `RECORDING_SIGNED_URL_TTL_SECONDS` | 600 | lifetime of each media link |
| `RECORDING_MAX_CHUNK_BYTES` / `RECORDING_MAX_SNAPSHOT_BYTES` | 16 MiB / 1 MiB | |
| `RECORDING_STALE_SEGMENT_MINUTES` | 15 | |
| `RECORDING_RETENTION_DAYS` | 90 | video, chunks and snapshots deleted after this; `0` = keep. Alert metadata, notes and the access log are kept |
| `FFMPEG_PATH` | bundled `ffmpeg-static` | without ffmpeg, files still play but seeking may be limited |
| `PROCTORING_MODE` | `optional` | `off` / `optional` / `required` |
| `PROCTORING_CONSENT_VERSION` | `2026-12-01` | bump when the disclosure text changes |
| `PROCTORING_EVENT_RATE_PER_MINUTE` | 30 | |
| `PROCTORING_SWEEP_INTERVAL_SECONDS` | 60 | stale/stuck segment finalization + retention (one instance at a time via a kv lock) |

Frontend: `NEXT_PUBLIC_PROCTORING_ASSET_BASE` (default `/mediapipe`) and
`NEXT_PUBLIC_PROCTORING_OBJECT_MODEL` (`efficientdet_lite2` default, or `efficientdet_lite0`).
`npm run dev` and `npm run build` run `scripts/setup-proctoring-assets.mjs`. The script copies the
wasm runtime and downloads the five model files (about 17 MB) into `public/mediapipe`, which is
git-ignored. Set `SKIP_PROCTORING_ASSETS=1` to skip it, for example when the assets come from a
CDN.

**S3:**
- Objects are written with SSE (AES256).
- **Keep the bucket private, with Block Public Access on.** Reviewers get presigned GET URLs
  valid for `RECORDING_SIGNED_URL_TTL_SECONDS`.
- The S3 SDK packages are optional dependencies, loaded only when `RECORDING_STORAGE_DRIVER=s3`.
- The S3 driver is implemented against the AWS SDK v3 API, but it has **not been tested against
  a live bucket here**. Do one upload/play/delete check in staging.

**Multiple backend instances:**
- Use `s3`. With `local`, every instance must share the same volume.
- Configure Redis (`REDIS_URL`): the sweeper lock and the alert rate cap use it.

## 5. Access control and privacy

- **Roles:** `candidate` (default), `reviewer`, `admin`.
  - The role is read from the database on every review request, so a demotion takes effect
    immediately.
  - Guests are never reviewers.
  - Admins can change roles at `/review/users`, but not their own.
- **Bootstrap the first admin** (from `ai-interview-backend/`):
  `npm run user:role -- someone@example.com admin`
- **Candidates:**
  - can only upload to their own sessions;
  - there is **no candidate endpoint that returns a recording, snapshot or other candidate's
    data**;
  - every candidate route checks ownership.
- **Reviewers:**
  - `POST /review/sessions/:id/media` returns short-lived signed URLs: an HMAC token for the
    `local` driver, a presigned URL for `s3`.
  - A URL expires after `RECORDING_SIGNED_URL_TTL_SECONDS`, and the player fetches a new one
    automatically.
  - There are **no public or permanent recording URLs**. Responses are `Cache-Control:
    no-store`.
- **Access log:** viewing the list, the detail page or the media, review actions, notes, exports
  and deletions are all written to `recording_access_logs`, which is shown on the detail page.
- **Retention:** automatic deletion after `RECORDING_RETENTION_DAYS`. Admins can delete a
  session's media at any time. Afterwards the media links return `410`.

## 6. Review dashboard (`/review`, reviewer/admin)

- **List:**
  - search by candidate name or email;
  - date range;
  - filters: has-RED / has-WARNING, review status, include in-progress;
  - per-session counts and pending alerts.
- **Detail:**
  - Player: play, pause, seek, speed 0.5–2×, and multi-segment navigation.
  - Timeline: alert markers. Clicking an alert jumps 3 s before it, and the jump is exact
    because alerts store segment + offset.
  - Alerts: RED/WARNING filter, keyframe, model, confidence, frame counts.
  - Per-alert actions: **Mark reviewed / Confirm / Dismiss**, each with an optional note and a
    history.
  - Session notes, overall review status, the access log, and admin media deletion.
- **Export:** CSV (spreadsheet formula injection neutralised) or JSON. Both carry the disclaimer
  that alerts are automated indicators requiring human judgement. A print view is also
  available.

## 7. Verification

- **Unit tests:**
  - backend `tests/proctoring.test.ts`, 21 tests: consent gating, chunk assembly and
    out-of-order/duplicate/conflicting chunks, interrupted upload → partial → repaired, ffmpeg
    remux producing seek cues, server severity, de-duplication, escalation, rate cap, snapshots,
    candidate isolation, reviewer/admin authorization, forged/expired tokens, Range streaming,
    access logs, review actions, export, demotion, retention;
  - frontend: rules (one face, no face, multiple faces, phone, devices, people, looking away,
    debounce/cooldown/gaps), head pose, alert↔video sync, upload queue retry/drop/persistence,
    consent gate and alert banner.
- **Real-browser end-to-end:** headless Chrome with a fake camera and microphone, running the
  production `ProctoringController` against the real backend (in-memory MongoDB replica set,
  local storage, ffmpeg). It covered:
  - recording;
  - a **camera unplug** → WARNING `camera_unavailable` linked to the recording at the right
    offset → the segment closes → the camera is reacquired → a new segment starts;
  - **network outage for 9 s** → chunks wait in IndexedDB → upload after reconnect;
  - both segments assembled `ready` and seekable, with no missing chunks;
  - a reviewer grant → `<video>` playback and seek through the signed URLs.
- **Not verified automatically, check by hand before go-live:**
  - a real webcam with a real phone held at normal distance;
  - a real USB camera unplug and an OS-level permission revoke;
  - a full interview with ElevenLabs voice running alongside recording;
  - S3 against a real bucket;
  - Safari / MP4.
