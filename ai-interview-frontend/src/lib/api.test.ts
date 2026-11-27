import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { ApiError } from "./apiClient";
import { useAuthStore } from "@/stores/auth";

type Call = { url: string; init: RequestInit };
let calls: Call[];

function respond(status: number, body: unknown, contentType = "application/json") {
  const payload = typeof body === "string" || body instanceof Blob ? body : JSON.stringify(body);
  return new Response(payload, { status, headers: { "Content-Type": contentType } });
}

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init);
    }),
  );
}

const pathOf = (c: Call) => `${c.init.method} ${new URL(c.url).pathname.replace(/^\/api\/v1/, "")}`;

beforeEach(() => {
  calls = [];
  useAuthStore.setState({ accessToken: "tok", status: "authenticated", user: null });
});
afterEach(() => vi.unstubAllGlobals());

describe("api endpoint contract", () => {
  it("submits answers to /interviews/sessions/:id/answer with the idempotency key", async () => {
    stubFetch(() => respond(200, { session: {}, answer: {}, interviewerMessage: {}, completed: false }));
    await api.submitAnswer("s1", "key-123", { questionMessageId: "q1", content: "hi", inputMode: "voice" });
    const c = calls[0]!;
    const headers = c.init.headers as Record<string, string>;
    expect(pathOf(c)).toBe("POST /interviews/sessions/s1/answer");
    expect(headers["Idempotency-Key"]).toBe("key-123");
    expect(headers.Authorization).toBe("Bearer tok");
    expect(JSON.parse(String(c.init.body))).toEqual({ questionMessageId: "q1", content: "hi", inputMode: "voice" });
  });

  it("creates sessions with an Idempotency-Key and reads the daily quota", async () => {
    stubFetch(() => respond(201, { session: { id: "s1" } }));
    await api.createSession({ configId: "c1" }, "create-key-1");
    await api.quota();
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(pathOf(calls[0]!)).toBe("POST /interviews/sessions");
    expect(headers["Idempotency-Key"]).toBe("create-key-1");
    expect(pathOf(calls[1]!)).toBe("GET /interviews/quota");
  });

  it("surfaces the server's quota message and code on 429", async () => {
    stubFetch(() =>
      respond(429, { error: { code: "QUOTA_EXCEEDED", message: "You have used all 5 guest interviews for today.", details: { remaining: 0 } } }),
    );
    const err = (await api.createSession({ configId: "c1" }, "k").catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("QUOTA_EXCEEDED");
    expect(err.message).toMatch(/used all 5 guest interviews/);
  });

  it("uses the spec routes for start, complete, retry, setup, options and usage", async () => {
    stubFetch(() => respond(200, {}));
    await api.startSession("s1", "k");
    await api.completeSession("s1", "candidate_ended");
    await api.retryTurn("s1");
    await api.createSetup({
      interviewType: "visa",
      subject: "Student visa",
      difficulty: "beginner",
      language: "en",
      mode: "text",
      durationMinutes: 10,
    });
    await api.interviewOptions();
    await api.usage();
    expect(calls.map(pathOf)).toEqual([
      "POST /interviews/sessions/s1/start",
      "POST /interviews/sessions/s1/complete",
      "POST /interviews/sessions/s1/retry",
      "POST /interviews/setup",
      "GET /interviews/options",
      "GET /usage",
    ]);
    expect((calls[0]!.init.headers as Record<string, string>)["Idempotency-Key"]).toBe("k");
  });

  it("requests TTS by message id only, never with free text", async () => {
    stubFetch(() => respond(200, "mp3", "audio/mpeg"));
    const b = await api.tts("s1", "m1");
    expect(b.size).toBe(3);
    expect(pathOf(calls[0]!)).toBe("POST /voice/tts");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ sessionId: "s1", messageId: "m1" });
  });

  it("maps a TTS configuration error to an ApiError with the server's reason", async () => {
    stubFetch(() =>
      respond(503, { error: { code: "TTS_NOT_CONFIGURED", message: "GEMINI_TTS_API_KEY is not configured" } }),
    );
    const err = (await api.tts("s1", "m1").catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("TTS_NOT_CONFIGURED");
    expect(err.message).toContain("GEMINI_TTS_API_KEY");
  });

  it("returns pending while the report is being generated", async () => {
    stubFetch(() => respond(202, { status: "running" }));
    await expect(api.getReport("s1")).resolves.toEqual({ ready: false, status: "running" });
  });
});
