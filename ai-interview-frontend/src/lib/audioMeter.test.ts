import { describe, expect, it } from "vitest";
import { computeBars, syntheticBars } from "./audioMeter";

describe("computeBars", () => {
  it("returns the requested number of normalised bars", () => {
    const freq = new Uint8Array(64).fill(255);
    const bars = computeBars(freq, 16);
    expect(bars).toHaveLength(16);
    expect(bars.every((b) => b === 1)).toBe(true);
  });

  it("is silent for silence and handles empty input", () => {
    expect(computeBars(new Uint8Array(64), 8).every((b) => b === 0)).toBe(true);
    expect(computeBars(new Uint8Array(0), 4)).toEqual([0, 0, 0, 0]);
    expect(computeBars(new Uint8Array(10), 0)).toEqual([]);
  });

  it("reflects energy in the lower (speech) bins", () => {
    const freq = new Uint8Array(64);
    for (let i = 0; i < 8; i++) freq[i] = 200;
    const bars = computeBars(freq, 8);
    expect(bars[0]).toBeGreaterThan(0.5);
    expect(bars[7]).toBe(0);
  });
});

describe("syntheticBars", () => {
  it("is flat when inactive and bounded when active", () => {
    expect(syntheticBars(5, 1000, false)).toEqual([0.08, 0.08, 0.08, 0.08, 0.08]);
    const active = syntheticBars(20, 1234, true);
    expect(active.every((v) => v >= 0.08 && v <= 1)).toBe(true);
  });
});
