/**
 * Maps whatever an exa-js call threw to one category, and that category to a
 * Temporal failure the retry policy understands.
 *
 * Temporal is the only retry layer. exa-js itself never retries, so there is
 * no nested retry loop to fight with.
 */
import { ExaAbortError, ExaError, ExaTimeoutError } from "exa-js";
import { ApplicationFailure } from "@temporalio/common";
import { ExaFailureType, type ExaFailureDetails } from "../shared/types";
import { redact } from "./redact";
import type { ResponseMeta } from "./exa-client";

export type ErrorCategory =
  | "auth"
  | "invalid_request"
  | "payment"
  | "rate_limited"
  | "server"
  | "timeout"
  | "network"
  | "cancelled"
  | "unknown";

export interface ClassifiedError {
  category: ErrorCategory;
  failureType: ExaFailureType;
  retryable: boolean;
  /** Did a request leave this process without an answer coming back? Then Exa may have done (and billed) the work. */
  outcomeUnknown: boolean;
  message: string;
  statusCode?: number;
  requestId?: string;
  tag?: string;
  retryAfterMs?: number;
}

export function classifyExaError(error: unknown, lastResponse?: ResponseMeta): ClassifiedError {
  const base = {
    requestId: (error as ExaError)?.requestId ?? lastResponse?.requestId,
    tag: (error as ExaError)?.tag,
  };
  const message = redact(error instanceof Error ? error.message : String(error));

  if (error instanceof ExaAbortError || (error instanceof Error && error.name === "AbortError")) {
    return { ...base, category: "cancelled", failureType: ExaFailureType.Unknown, retryable: false, outcomeUnknown: true, message };
  }
  // Check the timeout before ExaError: ExaTimeoutError extends ExaError with status 408.
  if (error instanceof ExaTimeoutError) {
    return { ...base, category: "timeout", failureType: ExaFailureType.Timeout, retryable: true, outcomeUnknown: true, message, statusCode: 408 };
  }
  if (error instanceof ExaError) {
    const statusCode = error.statusCode;
    const withStatus = { ...base, statusCode, message, outcomeUnknown: false };
    if (statusCode === 401 || statusCode === 403) return { ...withStatus, category: "auth", failureType: ExaFailureType.Auth, retryable: false };
    if (statusCode === 402) return { ...withStatus, category: "payment", failureType: ExaFailureType.Payment, retryable: false };
    if (statusCode === 429) {
      return { ...withStatus, category: "rate_limited", failureType: ExaFailureType.RateLimited, retryable: true, retryAfterMs: lastResponse?.status === 429 ? lastResponse.retryAfterMs : undefined };
    }
    if (statusCode === 408) return { ...withStatus, category: "timeout", failureType: ExaFailureType.Timeout, retryable: true };
    if (statusCode >= 500) {
      // A 5xx may come from a proxy in front of a request that did run; treat the outcome as unknown.
      return { ...withStatus, category: "server", failureType: ExaFailureType.Server, retryable: true, outcomeUnknown: true };
    }
    if (statusCode >= 400) return { ...withStatus, category: "invalid_request", failureType: ExaFailureType.InvalidRequest, retryable: false };
  }
  // Node's fetch rejects with TypeError("fetch failed") and puts the system error in `cause`.
  if (error instanceof TypeError && /fetch failed|network|socket|ECONN|ETIMEDOUT|ENOTFOUND/i.test(`${error.message} ${(error as { cause?: Error }).cause?.message ?? ""}`)) {
    return { ...base, category: "network", failureType: ExaFailureType.Network, retryable: true, outcomeUnknown: true, message: redact(`${error.message}: ${(error as { cause?: Error }).cause?.message ?? ""}`) };
  }
  return { ...base, category: "unknown", failureType: ExaFailureType.Unknown, retryable: true, outcomeUnknown: true, message };
}

export interface FailureContext {
  operation: string;
  /** Time left before the activity's schedule-to-close deadline, if known. */
  remainingMs?: number;
}

/**
 * Builds the `ApplicationFailure` an activity throws. The `type` is what the
 * workflow's `nonRetryableErrorTypes` and error handling match on.
 */
export function toApplicationFailure(c: ClassifiedError, ctx: FailureContext): ApplicationFailure {
  const details: ExaFailureDetails = {
    category: c.category,
    statusCode: c.statusCode,
    requestId: c.requestId,
    tag: c.tag,
    retryAfterMs: c.retryAfterMs,
    operation: ctx.operation,
  };
  let nonRetryable = !c.retryable;
  let note = "";
  // A Retry-After we cannot honour before the deadline is not worth another attempt.
  if (c.retryAfterMs !== undefined && ctx.remainingMs !== undefined && c.retryAfterMs >= ctx.remainingMs) {
    nonRetryable = true;
    note = ` (Retry-After ${Math.round(c.retryAfterMs / 1000)}s is past the activity deadline)`;
  }
  const where = [c.statusCode && `HTTP ${c.statusCode}`, c.requestId && `requestId ${c.requestId}`].filter(Boolean).join(", ");
  return ApplicationFailure.create({
    type: c.failureType,
    message: `${ctx.operation} failed: ${c.message}${where ? ` [${where}]` : ""}${note}`,
    nonRetryable,
    details: [details],
    nextRetryDelay: !nonRetryable && c.retryAfterMs !== undefined ? c.retryAfterMs : undefined,
  });
}
