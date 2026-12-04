import { describe, expect, it } from "vitest";
import { RULES, RuleEngine, type EpisodeSignal, type FaceObs, type ObjectObs, type Observation } from "./rules";

/**
 * These tests drive the rule engine with observation sequences in the exact shape the MediaPipe
 * wrapper produces, to verify thresholds, temporal validation, debounce and cooldown. (Whether
 * the models detect a real phone/face in a real camera image is a property of the models and is
 * verified with a webcam; see PROCTORING.md.)
 */
const FRAME = 250;
const ONE_FACE: FaceObs[] = [{ score: 0.95 }];

function run(engine: RuleEngine, frames: Partial<Observation>[], start = 0): EpisodeSignal[] {
  const out: EpisodeSignal[] = [];
  frames.forEach((f, i) => {
    out.push(...engine.process({ t: start + i * FRAME, faces: ONE_FACE, objects: [], pose: { yaw: 0, pitch: 0 }, ...f }));
  });
  return out;
}

const repeat = (n: number, f: Partial<Observation>) => Array.from({ length: n }, () => f);
const ids = () => {
  let i = 0;
  return () => `ep-${++i}`;
};

describe("rule engine: faces", () => {
  it("one steady face raises nothing", () => {
    expect(run(new RuleEngine(ids()), repeat(200, {}))).toEqual([]);
  });

  it("no face and no person for 5 s → left_frame; a short absence → nothing", () => {
    const e = new RuleEngine(ids());
    expect(run(e, repeat(8, { faces: [], objects: [] }))).toEqual([]); // 2 s
    const e2 = new RuleEngine(ids());
    const s = run(e2, repeat(30, { faces: [], objects: [] }));
    expect(s.map((x) => [x.kind, x.type])).toEqual([["start", "left_frame"]]);
    expect(s[0]!.confidence).toBeNull(); // absence has no model score
    expect(s[0]!.startedAt).toBe(0);
  });

  it("no face while a person is detected → face_missing (not left_frame)", () => {
    const person: ObjectObs = { label: "person", score: 0.8 };
    const s = run(new RuleEngine(ids()), repeat(30, { faces: [], objects: [person] }));
    expect(s.map((x) => x.type)).toEqual(["face_missing"]);
  });

  it("two confident faces sustained → multiple_faces with the second face's confidence; a flicker → nothing", () => {
    const two: FaceObs[] = [{ score: 0.97 }, { score: 0.82 }];
    const flicker = [...repeat(4, {}), { faces: two }, ...repeat(4, {}), { faces: two }, ...repeat(10, {})];
    expect(run(new RuleEngine(ids()), flicker)).toEqual([]);
    const s = run(new RuleEngine(ids()), repeat(12, { faces: two }));
    expect(s[0]).toMatchObject({ kind: "start", type: "multiple_faces", confidence: 0.82 });
  });

  it("a weak second face below threshold does not count", () => {
    expect(run(new RuleEngine(ids()), repeat(40, { faces: [{ score: 0.95 }, { score: 0.55 }] }))).toEqual([]);
  });

  it("a visible face with a modest score (as measured on real photos) is present, not missing", () => {
    expect(run(new RuleEngine(ids()), repeat(40, { faces: [{ score: 0.48 }], objects: [{ label: "person", score: 0.6 }] }))).toEqual([]);
  });

  it("head turned beyond threshold for 8 s → looking_away; brief glances → nothing", () => {
    const glances = Array.from({ length: 80 }, (_, i) => ({ pose: { yaw: i % 8 < 3 ? 50 : 5, pitch: 0 } }));
    expect(run(new RuleEngine(ids()), glances)).toEqual([]);
    const s = run(new RuleEngine(ids()), repeat(40, { pose: { yaw: -48, pitch: 3 } }));
    expect(s[0]).toMatchObject({ kind: "start", type: "looking_away" });
    expect(s[0]!.details).toMatchObject({ yawDeg: -48 });
    expect(run(new RuleEngine(ids()), repeat(60, { pose: { yaw: 25, pitch: 10 } }))).toEqual([]);
  });
});

describe("rule engine: objects (COCO classes only)", () => {
  const phone = (score: number): Partial<Observation> => ({ objects: [{ label: "cell phone", score }] });

  it("a phone with sustained confidence → phone_detected with peak confidence", () => {
    const frames = [phone(0.62), phone(0.71), phone(0.88), phone(0.66), phone(0.7), phone(0.74), phone(0.69), phone(0.8), phone(0.77), phone(0.7), phone(0.72)];
    const s = run(new RuleEngine(ids()), frames);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ kind: "start", type: "phone_detected", confidence: 0.88 });
    expect(s[0]!.details).toMatchObject({ label: "cell phone" });
  });

  it("low-confidence or sporadic phone detections are ignored", () => {
    expect(run(new RuleEngine(ids()), repeat(40, phone(0.35)))).toEqual([]);
    const sporadic = Array.from({ length: 40 }, (_, i) => (i % 4 === 0 ? phone(0.9) : {}));
    expect(run(new RuleEngine(ids()), sporadic)).toEqual([]);
  });

  it("laptop / tv → electronic_device; frames where the object model did not run do not count", () => {
    const s = run(new RuleEngine(ids()), repeat(20, { objects: [{ label: "laptop", score: 0.81 }] }));
    expect(s[0]).toMatchObject({ type: "electronic_device", confidence: 0.81 });
    expect(s[0]!.details).toMatchObject({ label: "laptop" });
    // objects: null = model skipped this frame: no signal either way
    expect(run(new RuleEngine(ids()), repeat(40, { objects: null }))).toEqual([]);
  });

  it("two people → multiple_people", () => {
    const s = run(new RuleEngine(ids()), repeat(20, { objects: [{ label: "person", score: 0.9 }, { label: "person", score: 0.75 }] }));
    expect(s.map((x) => x.type)).toContain("multiple_people");
  });
});

describe("rule engine: episodes, debounce and cooldown", () => {
  const phone = { objects: [{ label: "cell phone" as const, score: 0.8 }] };

  it("ends an episode after the clear time and reports its end", () => {
    const e = new RuleEngine(ids());
    const s = run(e, [...repeat(16, phone), ...repeat(20, {})]);
    expect(s.map((x) => x.kind)).toEqual(["start", "end"]);
    expect(s[1]!.id).toBe(s[0]!.id);
    expect(s[1]!.endedAt).toBe(15 * FRAME); // last frame with the phone
  });

  it("a re-detection inside the cooldown re-opens the same episode instead of a new alert", () => {
    const e = new RuleEngine(ids());
    const s = run(e, [...repeat(16, phone), ...repeat(20, {}), ...repeat(16, phone)]);
    expect(s.map((x) => x.kind)).toEqual(["start", "end", "update"]);
    expect(new Set(s.map((x) => x.id)).size).toBe(1);
  });

  it("after the cooldown a new detection is a new occurrence", () => {
    const e = new RuleEngine(ids());
    const gap = Math.ceil((RULES.phone_detected.cooldownMs + 2000) / FRAME);
    const s = run(e, [...repeat(16, phone), ...repeat(gap, {}), ...repeat(16, phone)]);
    const starts = s.filter((x) => x.kind === "start");
    expect(starts).toHaveLength(2);
    expect(starts[0]!.id).not.toBe(starts[1]!.id);
  });

  it("a sampling gap (throttled tab) restarts the window instead of extrapolating", () => {
    const e = new RuleEngine(ids());
    const s1 = run(e, repeat(6, { faces: [], objects: [] }), 0);
    const s2 = run(e, repeat(6, { faces: [], objects: [] }), 20_000);
    expect([...s1, ...s2]).toEqual([]);
  });

  it("flush closes open episodes (monitoring stopped)", () => {
    const e = new RuleEngine(ids());
    run(e, repeat(16, phone));
    expect(e.flush().map((x) => [x.kind, x.type])).toEqual([["end", "phone_detected"]]);
    expect(e.flush()).toEqual([]);
  });
});
