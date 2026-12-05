/**
 * One place that builds exa-js clients for the activities: credentials from
 * the environment, an optional base URL (for mocks), attribution headers, and
 * a fetch wrapper that records what each response said.
 *
 * Why the fetch wrapper: exa-js turns HTTP errors into `ExaError`, which keeps
 * the status, request ID and tag but not the response headers. Retry-After is
 * a header, and the retry layer (Temporal) needs it.
 */
import Exa from "exa-js";
import { createRequire } from "node:module";
import { registerSecret } from "./redact";

const pkg = createRequire(import.meta.url)("../../package.json") as { version: string };

/**
 * Integration identifier sent as `x-exa-integration`, following the
 * convention exa-mcp-server uses (one value per integration surface).
 * Proposed value; Exa assigns the final one.
 */
export const INTEGRATION_ID = process.env.EXA_TEMPORAL_INTEGRATION_ID ?? "temporal-typescript";
export const INTEGRATION_VERSION = pkg.version;

export function integrationHeaders(): Record<string, string> {
  return { "x-exa-integration": INTEGRATION_ID };
}

export interface ResponseMeta {
  url: string;
  method: string;
  status: number;
  requestId?: string;
  retryAfterMs?: number;
  durationMs: number;
}

export interface ExaClientOptions {
  apiKey?: string;
  baseUrl?: string;
  /** Called once per HTTP response, success or error, before exa-js reads the body. */
  onResponse?: (meta: ResponseMeta) => void;
  fetch?: typeof fetch;
}

export function resolveApiKey(apiKey?: string): string {
  const key = apiKey ?? process.env.EXA_API_KEY;
  if (!key) {
    throw new Error("EXA_API_KEY is not set in the worker's environment. Add it to .env (one EXA_API_KEY= line), then restart the worker: it reads .env only when it starts.");
  }
  return key;
}

export function createExaClient(options: ExaClientOptions = {}): Exa {
  const apiKey = resolveApiKey(options.apiKey);
  registerSecret(apiKey);
  const baseUrl = options.baseUrl ?? process.env.EXA_BASE_URL;
  const send = options.fetch ?? globalThis.fetch;
  const tracedFetch: typeof fetch = async (input, init) => {
    const started = performance.now();
    const response = await send(input, init);
    options.onResponse?.({
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      status: response.status,
      requestId: response.headers.get("x-request-id") ?? undefined,
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
      durationMs: Math.round(performance.now() - started),
    });
    return response;
  };
  return new Exa(apiKey, baseUrl, { fetch: tracedFetch });
}

/** Parses a Retry-After header: delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
