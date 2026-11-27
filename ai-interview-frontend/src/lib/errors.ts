import { ApiError } from "./apiClient";

/** Extracts per-field validation messages from an API validation error. */
export function fieldErrors(err: unknown): Record<string, string> {
  if (!(err instanceof ApiError) || !err.details) return {};
  const out: Record<string, string> = {};
  const d = err.details as unknown;
  if (Array.isArray(d)) {
    for (const issue of d as { path?: (string | number)[] | string; message?: string }[]) {
      const p = Array.isArray(issue.path) ? issue.path[issue.path.length - 1] : issue.path;
      if (p != null && issue.message) out[String(p)] = issue.message;
    }
  } else if (d && typeof d === "object") {
    const fe = (d as { fieldErrors?: Record<string, string[]> }).fieldErrors;
    if (fe) for (const [k, v] of Object.entries(fe)) if (v?.[0]) out[k] = v[0];
  }
  return out;
}

export function errorMessage(err: unknown, fallback = "Something went wrong."): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}
