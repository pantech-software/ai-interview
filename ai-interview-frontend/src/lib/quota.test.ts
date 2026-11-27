import { describe, expect, it } from "vitest";
import { summarizeQuota, timeUntil } from "./quota";
import type { InterviewQuota } from "./types";

const now = Date.parse("2026-11-27T20:48:00Z");
const base: InterviewQuota = {
  accountType: "guest",
  limit: 5,
  used: 2,
  remaining: 3,
  limitedBy: null,
  day: "2026-11-27",
  resetsAt: "2026-11-28T00:00:00.000Z",
  timezone: "UTC",
};

describe("timeUntil", () => {
  it("formats hours and minutes until reset", () => {
    expect(timeUntil(base.resetsAt, now)).toBe("3h 12m");
    expect(timeUntil(base.resetsAt, Date.parse("2026-11-27T23:30:00Z"))).toBe("30m");
    expect(timeUntil(base.resetsAt, Date.parse("2026-11-28T00:00:30Z"))).toBe("1m");
  });
});

describe("summarizeQuota", () => {
  it("shows remaining interviews and the server reset time", () => {
    const s = summarizeQuota(base, now);
    expect(s.title).toBe("3 of 5 interviews left today");
    expect(s.detail).toMatch(/Guest limit\. Resets at 00:00 UTC/);
    expect(s.detail).toMatch(/in 3h 12m/);
    expect(s).toMatchObject({ tone: "info", exhausted: false });
  });

  it("warns on the last interview", () => {
    expect(summarizeQuota({ ...base, used: 4, remaining: 1 }, now).tone).toBe("warning");
  });

  it("explains an exhausted guest allowance and suggests an account", () => {
    const s = summarizeQuota({ ...base, used: 5, remaining: 0, limitedBy: "account" }, now);
    expect(s).toMatchObject({ title: "Daily interview limit reached", tone: "danger", exhausted: true });
    expect(s.detail).toMatch(/used all 5 interviews for today/);
    expect(s.detail).toMatch(/Create a free account/);
  });

  it("explains a network-wide guest limit", () => {
    expect(summarizeQuota({ ...base, used: 0, remaining: 0, limitedBy: "network" }, now).detail).toMatch(/for your network/);
  });

  it("does not upsell registered users", () => {
    const s = summarizeQuota({ ...base, accountType: "user", limit: 10, used: 10, remaining: 0, limitedBy: "account" }, now);
    expect(s.detail).toMatch(/used all 10 interviews/);
    expect(s.detail).not.toMatch(/account to get/);
  });
});
