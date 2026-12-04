/**
 * What every Exa activity does around its one HTTP call:
 *
 *  1. Look the step up in the operation ledger; if an earlier attempt already
 *     got an answer, return it without calling Exa.
 *  2. Heartbeat while the request is open, so Temporal can deliver
 *     cancellation and notice a dead worker.
 *  3. Pass Temporal's cancellation signal to exa-js, so cancelling the
 *     activity aborts the HTTP request instead of leaving it running.
 *  4. Write the answer to the ledger before returning it to Temporal.
 *  5. Turn errors into typed, redacted Temporal failures, with Retry-After
 *     carried over as the next retry delay.
 */
import { Context, CancelledFailure } from "@temporalio/activity";
import type Exa from "exa-js";
import type Anthropic from "@anthropic-ai/sdk";
import type { SummaryConfig } from "../lib/claude-summary";
import { createExaClient, type ResponseMeta } from "../lib/exa-client";
import { classifyExaError, toApplicationFailure } from "../lib/error-classifier";
import type { OperationLedger, OperationRow } from "../lib/operation-ledger";
import type { EvidenceStore } from "../lib/evidence-store";
import type { Telemetry, ExaCallEvent } from "../lib/telemetry";
import { maybeInjectFault } from "../lib/faults";
import { spanAttributes, withExaSpan } from "../lib/exa-span";

export interface ActivityDeps {
  ledger: OperationLedger;
  evidence: EvidenceStore;
  telemetry: Telemetry;
  /** Builds the Exa client for one call. Tests pass a mock base URL through the environment instead. */
  exaFactory?: (onResponse: (meta: ResponseMeta) => void) => Exa;
  /** Optional Claude summary. Defaults: config from the environment, `new Anthropic({ maxRetries: 0 })`. */
  claude?: { config?: SummaryConfig; factory?: () => Anthropic };
}

export interface StepSpec {
  operation: string;
  stepKey: string;
  requestHash: string;
  /** Text for local logs only, when EXA_TEMPORAL_LOG_QUERIES=1. */
  queryForLogs?: string;
}

export interface CallOutcome<T> {
  value: T;
  requestId?: string;
  costDollars?: number;
  externalId?: string;
}

export interface StepContext {
  exa: Exa;
  signal: AbortSignal;
  opKey: string;
  op: OperationRow;
  interruptedAttempts: number;
  workflowId: string;
}

const HEARTBEAT_EVERY_MS = 1000;

export function workflowIdOf(ctx: Context): string {
  return ctx.info.workflowExecution?.workflowId ?? "standalone";
}

export function opKeyFor(workflowId: string, spec: Pick<StepSpec, "stepKey" | "requestHash">): string {
  return `${workflowId}/${spec.stepKey}/${spec.requestHash}`;
}

/** Keeps heartbeating until `stop()`; returns the stop function. */
export function startHeartbeat(ctx: Context, details?: () => unknown): () => void {
  ctx.heartbeat(details?.());
  const timer = setInterval(() => ctx.heartbeat(details?.()), HEARTBEAT_EVERY_MS);
  return () => clearInterval(timer);
}

export function remainingMs(ctx: Context): number | undefined {
  const { scheduledTimestampMs, scheduleToCloseTimeoutMs } = ctx.info;
  if (!scheduleToCloseTimeoutMs) return undefined;
  return scheduledTimestampMs + scheduleToCloseTimeoutMs - Date.now();
}

/** Rethrows Temporal's own cancellation reason when the activity was cancelled, so Temporal reports it as cancelled, not failed. */
export function throwIfCancelled(ctx: Context): void {
  if (ctx.cancellationSignal.aborted) {
    const reason = ctx.cancellationSignal.reason;
    throw reason instanceof CancelledFailure ? reason : new CancelledFailure(String(reason ?? "CANCELLED"));
  }
}

export async function runExaStep<T>(
  deps: ActivityDeps,
  spec: StepSpec,
  call: (step: StepContext) => Promise<CallOutcome<T>>,
): Promise<{ value: T; fromLedger: boolean; interruptedAttempts: number }> {
  const ctx = Context.current();
  const workflowId = workflowIdOf(ctx);
  const opKey = opKeyFor(workflowId, spec);
  const started = performance.now();
  const baseEvent = {
    event: "exa.call" as const,
    "temporal.workflow_id": workflowId,
    "temporal.activity_id": ctx.info.activityId,
    "temporal.activity_type": ctx.info.activityType,
    "temporal.attempt": ctx.info.attempt,
    ...deps.telemetry.base(),
    "exa.operation": spec.operation,
    "exa.step_key": spec.stepKey,
    ...(deps.telemetry.logQueries && spec.queryForLogs ? { "exa.query": spec.queryForLogs } : {}),
  };
  return withExaSpan(spec.operation, { "exa.step_key": spec.stepKey, "temporal.attempt": ctx.info.attempt }, async (span) => {
    const emit = (e: Partial<ExaCallEvent> & Pick<ExaCallEvent, "outcome" | "exa.cost_status">) => {
      span.setAttributes(spanAttributes(e));
      deps.telemetry.emit({ ...baseEvent, duration_ms: Math.round(performance.now() - started), ...e } as ExaCallEvent);
    };

    const { op, attemptId, interruptedAttempts } = deps.ledger.begin({
      opKey,
      workflowId,
      stepKey: spec.stepKey,
      kind: spec.operation,
      requestHash: spec.requestHash,
      temporalAttempt: ctx.info.attempt,
    });

    // EXA_TEMPORAL_LEDGER_REUSE=0 records but never reuses: "Temporal alone", for the benchmark.
    if (op.status === "succeeded" && op.result_json && process.env.EXA_TEMPORAL_LEDGER_REUSE !== "0") {
      deps.ledger.finishAttempt(attemptId, { outcome: "ledger_hit", costStatus: "none", requestId: op.request_id ?? undefined });
      emit({ outcome: "ledger_hit", "exa.cost_status": "none", "exa.request_id": op.request_id ?? undefined, interrupted_attempts: interruptedAttempts });
      return { value: JSON.parse(op.result_json) as T, fromLedger: true, interruptedAttempts };
    }

    let lastResponse: ResponseMeta | undefined;
    const exa = (deps.exaFactory ?? ((onResponse) => createExaClient({ onResponse })))((meta) => (lastResponse = meta));
    const stopHeartbeat = startHeartbeat(ctx);
    try {
      const outcome = await call({ exa, signal: ctx.cancellationSignal, opKey, op, interruptedAttempts, workflowId });
      // Ledger first: from here on a crash costs a ledger lookup, not another paid request.
      deps.ledger.succeed(opKey, outcome.value, { requestId: outcome.requestId, costDollars: outcome.costDollars, externalId: outcome.externalId });
      deps.ledger.finishAttempt(attemptId, {
        outcome: "ok",
        costStatus: outcome.costDollars === undefined ? "unknown" : "reported",
        statusCode: lastResponse?.status,
        requestId: outcome.requestId,
        costDollars: outcome.costDollars,
      });
      maybeInjectFault("after-ledger-write", spec.stepKey);
      emit({
        outcome: "ok",
        "http.response.status_code": lastResponse?.status,
        "exa.request_id": outcome.requestId,
        "exa.cost_dollars": outcome.costDollars,
        "exa.cost_status": outcome.costDollars === undefined ? "unknown" : "reported",
        interrupted_attempts: interruptedAttempts,
      });
      return { value: outcome.value, fromLedger: false, interruptedAttempts };
    } catch (error) {
      if (ctx.cancellationSignal.aborted) {
        deps.ledger.finishAttempt(attemptId, { outcome: "cancelled", costStatus: "unknown", errorCategory: "cancelled" });
        emit({ outcome: "cancelled", "exa.cost_status": "unknown", "error.type": "cancelled", reason: String((ctx.cancellationSignal.reason as Error)?.message ?? ctx.cancellationSignal.reason) });
        throwIfCancelled(ctx);
      }
      if ((error as Error)?.name === "ApplicationFailure") {
        deps.ledger.finishAttempt(attemptId, { outcome: "error", costStatus: "none", errorCategory: (error as { type?: string }).type });
        throw error;
      }
      const classified = classifyExaError(error, lastResponse);
      if (classified.outcomeUnknown && spec.operation === "agent.runs.create") deps.ledger.setStatus(opKey, "ambiguous");
      deps.ledger.finishAttempt(attemptId, {
        outcome: "error",
        costStatus: classified.outcomeUnknown ? "unknown" : "none",
        statusCode: classified.statusCode,
        requestId: classified.requestId,
        errorCategory: classified.category,
      });
      const failure = toApplicationFailure(classified, { operation: spec.operation, remainingMs: remainingMs(ctx) });
      emit({
        outcome: "error",
        "http.response.status_code": classified.statusCode,
        "exa.request_id": classified.requestId,
        "exa.cost_status": classified.outcomeUnknown ? "unknown" : "none",
        "error.type": classified.failureType,
        "error.retryable": !failure.nonRetryable,
        retry_after_ms: classified.retryAfterMs,
      });
      throw failure;
    } finally {
      stopHeartbeat();
    }
  });
}
