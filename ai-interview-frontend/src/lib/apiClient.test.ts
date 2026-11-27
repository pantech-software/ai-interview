import { describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError, toApiError } from "./apiClient";

function jsonRes(status: number, body: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const user = {
  id: "u1",
  name: "A",
  email: null,
  isGuest: true,
  preferences: { language: "en", inputMode: "text", autoPlayVoice: true, voiceId: null },
  createdAt: "",
};

function makeClient(responses: ((url: string, init: RequestInit) => Response)[]) {
  let token: string | null = "old-token";
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next(String(url), init ?? {});
  }) as unknown as typeof fetch;
  const onRefreshed = vi.fn((a: { accessToken: string }) => {
    token = a.accessToken;
  });
  const onAuthFailure = vi.fn(() => {
    token = null;
  });
  const client = new ApiClient({
    baseUrl: "http://api.test/api/v1",
    fetchImpl,
    getToken: () => token,
    onRefreshed,
    onAuthFailure,
  });
  return { client, calls, onRefreshed, onAuthFailure };
}

const authHeader = (init: RequestInit) => (init.headers as Record<string, string>).Authorization;

describe("ApiClient", () => {
  it("refreshes on 401 then retries the original request with the new token", async () => {
    const { client, calls, onRefreshed } = makeClient([
      () => jsonRes(401, { error: { code: "TOKEN_EXPIRED", message: "expired" } }),
      () => jsonRes(200, { user, accessToken: "new-token" }),
      () => jsonRes(200, { ok: true }),
    ]);
    await expect(client.request("/users/me")).resolves.toEqual({ ok: true });
    expect(calls.map((c) => c.url)).toEqual([
      "http://api.test/api/v1/users/me",
      "http://api.test/api/v1/auth/refresh",
      "http://api.test/api/v1/users/me",
    ]);
    expect(authHeader(calls[0].init)).toBe("Bearer old-token");
    expect(calls[1].init.credentials).toBe("include");
    expect(authHeader(calls[2].init)).toBe("Bearer new-token");
    expect(onRefreshed).toHaveBeenCalledOnce();
  });

  it("signals auth failure when refresh fails and surfaces the 401", async () => {
    const { client, onAuthFailure } = makeClient([
      () => jsonRes(401, { error: { code: "UNAUTHORIZED", message: "no" } }),
      () => jsonRes(401, { error: { code: "INVALID_REFRESH", message: "no" } }),
    ]);
    await expect(client.request("/users/me")).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    expect(onAuthFailure).toHaveBeenCalledOnce();
  });

  it("shares a single refresh across concurrent 401s", async () => {
    let refreshCount = 0;
    const handler = (url: string, init: RequestInit) => {
      if (url.endsWith("/auth/refresh")) {
        refreshCount++;
        return jsonRes(200, { user, accessToken: "new-token" });
      }
      return authHeader(init) === "Bearer new-token" ? jsonRes(200, { ok: 1 }) : jsonRes(401, {});
    };
    const { client } = makeClient(Array.from({ length: 10 }, () => handler));
    await Promise.all([client.request("/a"), client.request("/b")]);
    expect(refreshCount).toBe(1);
  });

  it("does not attempt refresh when retryOn401 is false", async () => {
    const { client, calls } = makeClient([() => jsonRes(401, { error: { code: "BAD_CREDENTIALS", message: "bad" } })]);
    await expect(client.request("/auth/register", { method: "POST", retryOn401: false })).rejects.toBeInstanceOf(ApiError);
    expect(calls).toHaveLength(1);
  });

  it("maps the error envelope including the retryable flag", async () => {
    const { client } = makeClient([
      () =>
        jsonRes(502, {
          error: { code: "AI_PROVIDER_ERROR", message: "Provider timed out", retryable: true },
          requestId: "req-1",
        }),
    ]);
    const err = (await client.request("/interviews/sessions/s1/answer", { method: "POST" }).catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 502,
      code: "AI_PROVIDER_ERROR",
      message: "Provider timed out",
      retryable: true,
      requestId: "req-1",
    });
  });

  it("respects an explicit retryable:false and defaults by status otherwise", () => {
    expect(toApiError(503, { error: { code: "X", message: "m", retryable: false } }).retryable).toBe(false);
    expect(toApiError(409, { error: { code: "SESSION_BUSY", message: "busy" } }).retryable).toBe(false);
    expect(toApiError(503, undefined).retryable).toBe(true);
    expect(toApiError(400, "not json").code).toBe("HTTP_400");
  });

  it("maps network failures to a retryable NETWORK_ERROR", async () => {
    const { client } = makeClient([
      () => {
        throw new TypeError("Failed to fetch");
      },
    ]);
    await expect(client.request("/x")).rejects.toMatchObject({ code: "NETWORK_ERROR", status: 0, retryable: true });
  });

  it("returns status for 202 responses via requestRaw", async () => {
    const { client } = makeClient([() => jsonRes(202, { status: "running" })]);
    await expect(client.requestRaw("/interviews/sessions/s1/report")).resolves.toEqual({ status: 202, data: { status: "running" } });
  });
});
