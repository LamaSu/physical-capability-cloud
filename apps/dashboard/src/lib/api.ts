/**
 * Minimal API client for the PCC gateway. Requests go to the configured
 * gateway only (lib/authorized-fetch.ts); in dev, Vite proxies /api to it.
 */

import { authorizedFetch } from "./authorized-fetch.js";
import { scopeErrorMessage } from "./scope-notice.js";
import { retryAfterDate } from "./refusal-text.js";

const API_BASE = "/api";

/** A failed call: the server's words, its status, and the Retry-After seconds when it gave them. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterS: number | null) {
    super(message);
  }
}

function apiError(message: string, res: Response): ApiError {
  const now = Date.now();
  const at = retryAfterDate(res.headers.get("retry-after"), now);
  return new ApiError(message, res.status, at === null ? null : Math.max(0, (at.getTime() - now) / 1000));
}

/**
 * The query client's wait before its one retry: a 429, or a 503 with Retry-After, waits exactly the
 * time the server gave (at most 60 s); everything else keeps the query library's default delay.
 */
export function queryRetryDelay(attempt: number, error: unknown): number {
  if (error instanceof ApiError && error.retryAfterS !== null && (error.status === 429 || error.status === 503)) {
    return Math.min(60, error.retryAfterS) * 1000;
  }
  return Math.min(1000 * 2 ** attempt, 30_000);
}

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await authorizedFetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const notice = await scopeErrorMessage(res, path.startsWith("/api/") ? path : `${API_BASE}${path}`, "POST");
    if (notice) throw apiError(notice, res);
    let message = `API error: ${res.status}`;
    try {
      const json = (await res.json()) as { error?: string; message?: string };
      if (json.message) message = json.message;
      else if (json.error) message = json.error;
    } catch {
      // ignore parse error — keep the status message
    }
    throw apiError(message, res);
  }
  return res.json() as Promise<T>;
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await authorizedFetch(`${API_BASE}${path}`);
  if (!res.ok) {
    let message = `API error: ${res.status}`;
    try {
      const json = (await res.json()) as { error?: string; message?: string };
      if (json.message) message = json.message;
      else if (json.error) message = json.error;
    } catch {
      // ignore parse error — keep the status message
    }
    throw apiError(message, res);
  }
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Setup API types
// ---------------------------------------------------------------------------

export interface GenerateConfigResponse {
  config: {
    kernelId: string;
    devices: Array<{
      id: string;
      type: string;
      adapterType: string;
      config: Record<string, unknown>;
    }>;
    mockMode?: boolean;
  };
  envLine: string;
  configJson: string;
}

export interface ValidateResponse {
  valid: boolean;
  checks: Array<{ name: string; status: "pass" | "warn" | "fail"; message: string }>;
  errors: string[];
  warnings: string[];
}

export interface RegisterDeviceResponse {
  device: {
    id: string;
    kernelId: string;
    type: string;
    model: string;
    adapterType: string;
    status: string;
  };
  registered: boolean;
}

export interface TestJobResponse {
  jobId: string;
  deviceId: string | null;
  status: string;
  ran?: boolean;
  passed?: boolean;
  simulated?: boolean;
  evidenceBundleId: string | null;
  duration: number;
}
