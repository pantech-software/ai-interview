/**
 * Temporal validation of per-frame model outputs into alert EPISODES.
 *
 * A single frame never raises an alert. Each rule has:
 *   - a per-frame condition on real model output (thresholded by confidence),
 *   - a sustain window: the condition must hold in at least `minRatio` of the frames observed over
 *     the last `sustainMs`, with at least `minFrames` frames and the latest frame a hit,
 *   - a clear time: the episode ends after `clearMs` without a hit,
 *   - a cooldown: a re-trigger within `cooldownMs` of the end re-opens the SAME episode (no new
 *     alert), which prevents alert spam from flickering detections.
 * Sampling gaps (e.g. a throttled background tab) reset the window rather than being counted.
 *
 * Only COCO classes the object model actually has are used: "cell phone", "laptop", "tv",
 * "person". There is no "tablet" class, so tablets are not claimed.
 */
import type { ClientEventType } from "./types";

export const OBJECT_LABELS = ["cell phone", "laptop", "tv", "person"] as const;
export type ObjectLabel = (typeof OBJECT_LABELS)[number];

export interface FaceObs {
  score: number;
  box?: Box;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface ObjectObs {
  label: ObjectLabel;
  score: number;
  box?: Box;
}

/** One analysed frame. `faces`/`objects` are null when that model did not run on this frame. */
export interface Observation {
  /** Monotonic time (performance.now()). */
  t: number;
  faces: FaceObs[] | null;
  objects: ObjectObs[] | null;
  /** Head pose of the single detected face (null when not exactly one face / not computed). */
  pose: { yaw: number; pitch: number } | null;
}

export interface RuleConfig {
  sustainMs: number;
  minRatio: number;
  minFrames: number;
  clearMs: number;
  cooldownMs: number;
}

export const THRESHOLDS = {
  /**
   * A face counts as PRESENT at this merged BlazeFace score. Deliberately low: in real-photo tests
   * visible faces scored as low as ~0.48 (framing, lighting, skin tone), and an absence alert must
   * need strong evidence of absence. Spurious detections were measured up to ~0.41.
   */
  faceScore: 0.45,
  /** Each of 2+ faces must reach this to count toward "multiple faces" (alerting needs strong evidence). */
  extraFaceScore: 0.6,
  personScore: 0.5,
  extraPersonScore: 0.6,
  phoneScore: 0.5,
  deviceScore: 0.6,
  yawDeg: 35,
  pitchDeg: 28,
  /** A person detection this recent counts as "present" for the face-missing vs left-frame split. */
  personRecencyMs: 2500,
} as const;

export const RULES: Record<Exclude<ClientEventType, "camera_unavailable" | "camera_permission_revoked">, RuleConfig> = {
  face_missing: { sustainMs: 5000, minRatio: 0.85, minFrames: 8, clearMs: 1500, cooldownMs: 15000 },
  left_frame: { sustainMs: 5000, minRatio: 0.85, minFrames: 8, clearMs: 1500, cooldownMs: 15000 },
  multiple_faces: { sustainMs: 2000, minRatio: 0.7, minFrames: 5, clearMs: 2000, cooldownMs: 20000 },
  multiple_people: { sustainMs: 2500, minRatio: 0.7, minFrames: 4, clearMs: 2500, cooldownMs: 20000 },
  looking_away: { sustainMs: 8000, minRatio: 0.8, minFrames: 12, clearMs: 2000, cooldownMs: 20000 },
  phone_detected: { sustainMs: 2500, minRatio: 0.6, minFrames: 4, clearMs: 3000, cooldownMs: 30000 },
  electronic_device: { sustainMs: 3000, minRatio: 0.7, minFrames: 5, clearMs: 3000, cooldownMs: 30000 },
};
export type RuleType = keyof typeof RULES;

/** Frames further apart than this are a sampling gap: the window restarts. */
const MAX_GAP_MS = 3000;

export interface EpisodeSignal {
  kind: "start" | "update" | "end";
  /** Stable id for the episode (used as the server clientEventId). */
  id: string;
  type: RuleType;
  /** Monotonic time of the first hit of the episode. */
  startedAt: number;
  endedAt: number | null;
  /** Peak model confidence observed during the episode (null for absence rules). */
  confidence: number | null;
  details: Record<string, unknown>;
}

interface Sample {
  t: number;
  hit: boolean;
  conf: number | null;
  meta?: Record<string, unknown>;
}

class Tracker {
  samples: Sample[] = [];
  active = false;
  episode: { id: string; startedAt: number; peak: number | null; hits: number; frames: number; lastHit: number; meta: Record<string, unknown> } | null = null;
  lastEnded: { at: number } | null = null;

  constructor(
    readonly type: RuleType,
    readonly cfg: RuleConfig,
    private readonly newId: () => string,
  ) {}

  update(s: Sample): EpisodeSignal | null {
    const last = this.samples.at(-1);
    if (last && s.t - last.t > MAX_GAP_MS) this.samples = [];
    this.samples.push(s);
    const horizon = s.t - Math.max(this.cfg.sustainMs, this.cfg.clearMs) - 500;
    while (this.samples.length && this.samples[0]!.t < horizon) this.samples.shift();

    if (this.active && this.episode) {
      if (s.hit) {
        this.episode.hits++;
        this.episode.lastHit = s.t;
        if (s.conf != null) this.episode.peak = Math.max(this.episode.peak ?? 0, s.conf);
        if (s.meta) Object.assign(this.episode.meta, s.meta);
      }
      this.episode.frames++;
      if (s.t - this.episode.lastHit >= this.cfg.clearMs) {
        this.active = false;
        this.lastEnded = { at: this.episode.lastHit };
        return this.signal("end", this.episode.lastHit);
      }
      return null;
    }

    if (!s.hit) return null;
    const windowStart = s.t - this.cfg.sustainMs;
    const inWindow = this.samples.filter((x) => x.t >= windowStart);
    if (inWindow.length < this.cfg.minFrames) return null;
    // The observed frames must actually span the sustain window (no extrapolation).
    if (s.t - inWindow[0]!.t < this.cfg.sustainMs * 0.9) return null;
    const hits = inWindow.filter((x) => x.hit);
    if (hits.length / inWindow.length < this.cfg.minRatio) return null;

    const peak = hits.reduce<number | null>((m, x) => (x.conf == null ? m : Math.max(m ?? 0, x.conf)), null);
    const meta = Object.assign({}, ...hits.map((h) => h.meta ?? {}));
    const reopen = this.episode && this.lastEnded && s.t - this.lastEnded.at < this.cfg.cooldownMs;
    this.active = true;
    if (reopen && this.episode) {
      this.episode.lastHit = s.t;
      this.episode.hits += hits.length;
      this.episode.frames += inWindow.length;
      if (peak != null) this.episode.peak = Math.max(this.episode.peak ?? 0, peak);
      Object.assign(this.episode.meta, meta);
      return this.signal("update", null);
    }
    this.episode = { id: this.newId(), startedAt: hits[0]!.t, peak, hits: hits.length, frames: inWindow.length, lastHit: s.t, meta };
    return this.signal("start", null);
  }

  /** Ends an open episode (monitoring stopped). */
  flush(): EpisodeSignal | null {
    if (!this.active || !this.episode) return null;
    this.active = false;
    this.lastEnded = { at: this.episode.lastHit };
    return this.signal("end", this.episode.lastHit);
  }

  private signal(kind: EpisodeSignal["kind"], endedAt: number | null): EpisodeSignal {
    const e = this.episode!;
    return {
      kind,
      id: e.id,
      type: this.type,
      startedAt: e.startedAt,
      endedAt,
      confidence: e.peak == null ? null : Math.round(e.peak * 1000) / 1000,
      details: {
        ...e.meta,
        framesObserved: e.frames,
        framesWithDetection: e.hits,
        hitRatio: Math.round((e.hits / Math.max(1, e.frames)) * 100) / 100,
        rule: { sustainMs: this.cfg.sustainMs, minRatio: this.cfg.minRatio },
      },
    };
  }
}

export class RuleEngine {
  private readonly trackers: Record<RuleType, Tracker>;
  private lastPersonAt = -Infinity;

  constructor(newId: () => string = () => crypto.randomUUID()) {
    this.trackers = Object.fromEntries(
      (Object.keys(RULES) as RuleType[]).map((t) => [t, new Tracker(t, RULES[t], newId)]),
    ) as Record<RuleType, Tracker>;
  }

  /** Feeds one frame's model outputs; returns the episode signals it produced. */
  process(o: Observation): EpisodeSignal[] {
    const out: EpisodeSignal[] = [];
    const push = (s: EpisodeSignal | null) => s && out.push(s);
    const T = THRESHOLDS;

    if (o.objects) {
      const persons = o.objects.filter((x) => x.label === "person" && x.score >= T.personScore);
      if (persons.length) this.lastPersonAt = o.t;
      const strongPersons = persons.filter((x) => x.score >= T.extraPersonScore);
      push(
        this.trackers.multiple_people.update({
          t: o.t,
          hit: strongPersons.length >= 2,
          conf: strongPersons.length >= 2 ? strongPersons.map((p) => p.score).sort((a, b) => b - a)[1]! : null,
          meta: strongPersons.length >= 2 ? { label: "person", maxCount: strongPersons.length } : undefined,
        }),
      );
      const phones = o.objects.filter((x) => x.label === "cell phone" && x.score >= T.phoneScore);
      const best = phones.sort((a, b) => b.score - a.score)[0];
      push(
        this.trackers.phone_detected.update({
          t: o.t,
          hit: !!best,
          conf: best?.score ?? null,
          meta: best ? { label: "cell phone", model: "EfficientDet (COCO)" } : undefined,
        }),
      );
      const devices = o.objects.filter((x) => (x.label === "laptop" || x.label === "tv") && x.score >= T.deviceScore);
      const dev = devices.sort((a, b) => b.score - a.score)[0];
      push(
        this.trackers.electronic_device.update({
          t: o.t,
          hit: !!dev,
          conf: dev?.score ?? null,
          meta: dev ? { label: dev.label, model: "EfficientDet (COCO)" } : undefined,
        }),
      );
    }

    if (o.faces) {
      const faces = o.faces.filter((f) => f.score >= T.faceScore);
      const extra = faces.filter((f) => f.score >= T.extraFaceScore);
      push(
        this.trackers.multiple_faces.update({
          t: o.t,
          hit: extra.length >= 2,
          conf: extra.length >= 2 ? extra.map((f) => f.score).sort((a, b) => b - a)[1]! : null,
          meta: extra.length >= 2 ? { maxFaces: extra.length, model: "BlazeFace" } : undefined,
        }),
      );
      const none = faces.length === 0;
      const personPresent = o.t - this.lastPersonAt <= T.personRecencyMs;
      push(this.trackers.face_missing.update({ t: o.t, hit: none && personPresent, conf: null, meta: none ? { personDetected: true } : undefined }));
      push(this.trackers.left_frame.update({ t: o.t, hit: none && !personPresent, conf: null, meta: none ? { personDetected: false } : undefined }));

      if (faces.length === 1 && o.pose) {
        const away = Math.abs(o.pose.yaw) > T.yawDeg || Math.abs(o.pose.pitch) > T.pitchDeg;
        push(
          this.trackers.looking_away.update({
            t: o.t,
            hit: away,
            conf: null,
            meta: away ? { yawDeg: Math.round(o.pose.yaw), pitchDeg: Math.round(o.pose.pitch), thresholdDeg: { yaw: T.yawDeg, pitch: T.pitchDeg } } : undefined,
          }),
        );
      } else if (faces.length !== 1) {
        // No pose to judge: neither a hit nor evidence against; let the episode clear naturally.
        push(this.trackers.looking_away.update({ t: o.t, hit: false, conf: null }));
      }
    }
    return out;
  }

  /** Closes every open episode (monitoring stopped / camera lost). */
  flush(): EpisodeSignal[] {
    return (Object.values(this.trackers).map((t) => t.flush()).filter(Boolean) as EpisodeSignal[]);
  }

  isActive(type: RuleType) {
    return this.trackers[type].active;
  }
}
