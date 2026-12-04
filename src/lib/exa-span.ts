/**
 * The `exa.<operation>` span around each Exa request. Uses only
 * @opentelemetry/api, so with no tracer provider registered (tracing off) it
 * is a no-op. Setup lives in `otel.ts`.
 */
import { SpanKind, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import { INTEGRATION_VERSION } from "./exa-client";

export const TRACER_NAME = "exa-temporal";

/**
 * Runs `fn` inside an `exa.<operation>` CLIENT span. A no-op span when no
 * provider is registered, so this costs nothing with tracing off.
 */
export async function withExaSpan<T>(operation: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  const tracer = trace.getTracer(TRACER_NAME, INTEGRATION_VERSION);
  return tracer.startActiveSpan(`exa.${operation}`, { kind: SpanKind.CLIENT, attributes: { "exa.operation": operation, ...attributes } }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error)?.name });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Keeps span attributes to numbers, strings and booleans, and never the query text. */
export function spanAttributes(e: Record<string, unknown>): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(e)) {
    if (k === "exa.query" || k === "event") continue;
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") out[k] = v;
  }
  return out;
}
