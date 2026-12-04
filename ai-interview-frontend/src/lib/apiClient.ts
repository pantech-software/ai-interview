import type { AuthResponse } from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(opts: {
    status: number;
    code: string;
    message: string;
    retryable: boolean;
    details?: unknown;
    requestId?: string;
  }) {
    super(opts.message);
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable;
    this.details = opts.details;
    this.requestId = opts.requestId;
  }
}

const RETRYABLE_STATUSES = new Set([0, 408, 429, 502, 503, 504]);

/** Maps a non-2xx response body into an ApiError per the contract's error envelope. */
export function toApiError(status: number, body: unknown): ApiError {
  const envelope =
    body && typeof body === "object" && "error" in body
      ? (body as {
          error?: {
            code?: string;
            message?: string;
            details?: unknown;
            retryable?: boolean;
          };
          requestId?: string;
        })
      : undefined;
  const err = envelope?.error;
  return new ApiError({
    status,
    code: err?.code ?? `HTTP_${status}`,
    message: err?.message ?? `Request failed with status ${status}`,
    retryable:
      typeof err?.retryable === "boolean"
        ? err.retryable
        : RETRYABLE_STATUSES.has(status),
    details: err?.details,
    requestId: envelope?.requestId,
  });
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  /** Binary body sent as-is (recording chunks, snapshots); takes precedence over `body`. */
  rawBody?: Blob | ArrayBuffer;
  /** Content-Type for `rawBody` (default application/octet-stream). */
  rawContentType?: string;
  headers?: Record<string, string>;
  /** Attach bearer token (default true). */
  auth?: boolean;
  /** Attempt a single token refresh + retry on 401 (default true). */
  retryOn401?: boolean;
  signal?: AbortSignal;
}

export interface ApiClientDeps {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  getToken: () => string | null;
  onRefreshed: (auth: AuthResponse) => void;
  onAuthFailure: () => void;
}

export interface RawResult<T> {
  status: number;
  data: T;
}

export class ApiClient {
  private refreshing: Promise<AuthResponse | null> | null = null;

  constructor(private readonly deps: ApiClientDeps) {}

  private get fetch(): typeof fetch {
    return this.deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Exchanges the httpOnly refresh cookie for a new access token. Concurrent
   * callers share one in-flight refresh so token rotation is not raced.
   */
  refresh(): Promise<AuthResponse | null> {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        try {
          const res = await this.fetch(`${this.deps.baseUrl}/auth/refresh`, {
            method: "POST",
            credentials: "include",
            headers: { Accept: "application/json" },
          });
          if (!res.ok) return null;
          const data = (await res.json()) as AuthResponse;
          this.deps.onRefreshed(data);
          return data;
        } catch {
          return null;
        } finally {
          // Clear on next tick so simultaneous awaiters see the same promise.
          setTimeout(() => {
            this.refreshing = null;
          }, 0);
        }
      })();
    }
    return this.refreshing;
  }

  private async send(path: string, opts: RequestOptions, token: string | null) {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...opts.headers,
    };
    let body: BodyInit | undefined;
    if (opts.rawBody !== undefined) {
      headers["Content-Type"] = opts.rawContentType ?? "application/octet-stream";
      body = opts.rawBody;
    } else if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    if (opts.auth !== false && token) headers.Authorization = `Bearer ${token}`;
    return this.fetch(`${this.deps.baseUrl}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body,
      credentials: "include",
      signal: opts.signal,
    });
  }

  /** Performs the request, handling 401 → refresh → retry once. Returns the raw Response. */
  async fetchResponse(path: string, opts: RequestOptions = {}): Promise<Response> {
    let res: Response;
    try {
      res = await this.send(path, opts, this.deps.getToken());
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      throw new ApiError({
        status: 0,
        code: "NETWORK_ERROR",
        message: "Unable to reach the server. Check your connection.",
        retryable: true,
      });
    }

    if (res.status === 401 && opts.auth !== false && opts.retryOn401 !== false) {
      const refreshed = await this.refresh();
      if (!refreshed) {
        this.deps.onAuthFailure();
        return res;
      }
      try {
        res = await this.send(path, opts, refreshed.accessToken);
      } catch {
        throw new ApiError({
          status: 0,
          code: "NETWORK_ERROR",
          message: "Unable to reach the server. Check your connection.",
          retryable: true,
        });
      }
      if (res.status === 401) this.deps.onAuthFailure();
    }
    return res;
  }

  async requestRaw<T>(path: string, opts: RequestOptions = {}): Promise<RawResult<T>> {
    const res = await this.fetchResponse(path, opts);
    const text = res.status === 204 ? "" : await res.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    if (!res.ok) throw toApiError(res.status, data);
    return { status: res.status, data: data as T };
  }

  async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return (await this.requestRaw<T>(path, opts)).data;
  }
}
