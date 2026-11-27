import { describe, expect, it } from "vitest";
import { formatRemaining, timerTone, typeLabel } from "./format";

describe("timer formatting", () => {
  it("formats remaining time as m:ss and never goes negative", () => {
    expect(formatRemaining(15 * 60_000)).toBe("15:00");
    expect(formatRemaining(61_000)).toBe("1:01");
    expect(formatRemaining(500)).toBe("0:01");
    expect(formatRemaining(0)).toBe("0:00");
    expect(formatRemaining(-5000)).toBe("0:00");
  });

  it("escalates urgency near the end", () => {
    expect(timerTone(null)).toBe("normal");
    expect(timerTone(10 * 60_000)).toBe("normal");
    expect(timerTone(2 * 60_000)).toBe("warning");
    expect(timerTone(30_000)).toBe("critical");
  });
});

describe("typeLabel", () => {
  it("labels known types and humanises unknown ones", () => {
    expect(typeLabel("university_admission")).toBe("University admission");
    expect(typeLabel("visa")).toBe("Visa interview");
    expect(typeLabel("some_new_type")).toBe("Some New Type");
  });
});
