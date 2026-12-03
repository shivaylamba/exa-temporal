/**
 * Exa Agent runs: create once, poll durably, cancel on the server.
 *
 * Creating a run starts paid work on Exa's side, so a retried create must not
 * start a second run. Three layers, checked in this order:
 *
 *  1. Ledger: an earlier attempt recorded the run ID -> reuse it.
 *  2. Reconcile: an earlier attempt sent the create and never saw the answer
 *     -> list recent runs and adopt the one tagged with this operation key in
 *     `metadata.exaTemporalOpKey`.
 *  3. Idempotency-Key header: Exa's Agent API returns the existing run when
 *     the same key is sent again (verified against the live API; it matches on
 *     the key alone, so the key includes a hash of the request).
 *
 * With `EXA_TEMPORAL_AGENT_IDEMPOTENCY=ledger-only` layer 3 is off, and an
 * attempt that cannot reconcile fails with `ExaAmbiguousOperation` instead
 * of creating a run that might be a duplicate.
 */
import { createHash } from "node:crypto";
import { ApplicationFailure, Context } from "@temporalio/activity";
import type { AgentRun } from "exa-js";
import { createExaClient, integrationHeaders, type ResponseMeta } from "../lib/exa-client";
import { classifyExaError, toApplicationFailure } from "../lib/error-classifier";
import { stableHash } from "../shared/research-plan";
import {
  ExaFailureType,
  type AgentRunSnapshot,
  type StartAgentRunInput,
  type StartAgentRunResult,
} from "../shared/types";
import { opKeyFor, remainingMs, runExaStep, startHeartbeat, throwIfCancelled, workflowIdOf, type ActivityDeps } from "./runtime";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

export function idempotencyKeyFor(opKey: string): string {
  return `exa-temporal-${createHash("sha256").update(opKey).digest("hex").slice(0, 40)}`;
}

function idempotencyMode(): "header" | "ledger-only" {
  return process.env.EXA_TEMPORAL_AGENT_IDEMPOTENCY === "ledger-only" ? "ledger-only" : "header";
}

function snapshot(run: AgentRun): AgentRunSnapshot {
  const citations = new Map<string, { url: string; title?: string | null }>();
  for (const g of run.output?.grounding ?? []) for (const c of g.citations ?? []) citations.set(c.url, { url: c.url, title: c.title });
  return {
    runId: run.id,
    status: run.status,
    stopReason: run.stopReason ?? null,
    text: run.output?.text ?? null,
    structured: run.output?.structured,
    citations: [...citations.values()],
    costDollars: run.costDollars?.total,
    usage: run.usage as Record<string, unknown> | undefined,
    error: run.error?.message,
  };
}

export function createAgentActivities(deps: ActivityDeps) {
  const newClient = (onResponse: (m: ResponseMeta) => void) => (deps.exaFactory ?? ((cb) => createExaClient({ onResponse: cb })))(onResponse);

  async function startAgentRun(input: StartAgentRunInput): Promise<StartAgentRunResult> {
    const requestHash = stableHash(input.params);
    const mode = idempotencyMode();
    const attemptStartedAt = Date.now();
    const { value, fromLedger } = await runExaStep<StartAgentRunResult>(
      deps,
      { operation: "agent.runs.create", stepKey: input.stepKey, requestHash, queryForLogs: input.params.query },
      async ({ exa, signal, opKey, op, interruptedAttempts, workflowId }) => {
        const idempotencyKey = idempotencyKeyFor(opKey);
        const uncertain = op.status === "ambiguous" || interruptedAttempts > 0;
        if (uncertain) {
          const found = await findRunByOpKey(exa, opKey, signal);
          if (found) {
            deps.telemetry.emit({ event: "exa.agent.reconciled", "temporal.workflow_id": workflowId, "exa.agent_run_id": found.id });
            return { value: { runId: found.id, status: found.status, via: "reconciled-by-metadata" as const, idempotencyKey }, externalId: found.id };
          }
          if (mode === "ledger-only") {
            throw ApplicationFailure.create({
              type: ExaFailureType.AmbiguousOperation,
              nonRetryable: true,
              message:
                "An earlier attempt sent an Agent run create request and never saw the answer, and no run tagged with this operation " +
                "was found. Not creating another run, since it could be a duplicate. Check the Exa dashboard, then retry or reset the workflow.",
              details: [{ category: "ambiguous", operation: "agent.runs.create", opKey }],
            });
          }
        }
        const run = await exa.agent.runs.create(
          {
            ...input.params,
            metadata: { exaTemporalOpKey: opKey, temporalWorkflowId: workflowId },
          },
          {
            signal,
            timeout: input.requestTimeoutMs ?? 30_000,
            headers: { ...integrationHeaders(), ...(mode === "header" ? { "Idempotency-Key": idempotencyKey } : {}) },
          },
        );
        // The Agent API dedupes on the key alone and returns the original run even for a different body.
        const echoed = (run.request as { metadata?: { exaTemporalOpKey?: string } } | undefined)?.metadata?.exaTemporalOpKey;
        if (echoed && echoed !== opKey) {
          throw ApplicationFailure.create({
            type: ExaFailureType.InvalidRequest,
            nonRetryable: true,
            message: `Idempotency key collision: Exa returned run ${run.id}, which belongs to operation ${echoed}`,
          });
        }
        const createdAt = run.createdAt ? Date.parse(run.createdAt) : NaN;
        const via = uncertain && createdAt < attemptStartedAt - 1000 ? ("idempotency-key" as const) : ("created" as const);
        return { value: { runId: run.id, status: run.status, via, idempotencyKey }, externalId: run.id };
      },
    );
    return fromLedger ? { ...value, via: "ledger" } : value;
  }

  /**
   * Polls a run until it finishes. Safe to retry and to move between workers:
   * it only reads, and the poll count survives in heartbeat details.
   */
  async function waitForAgentRun(input: { runId: string; stepKey: string; requestHash: string; pollSeconds: number }): Promise<AgentRunSnapshot> {
    const ctx = Context.current();
    const workflowId = workflowIdOf(ctx);
    let polls = (ctx.info.heartbeatDetails as { polls?: number } | undefined)?.polls ?? 0;
    let lastStatus = "unknown";
    let lastResponse: ResponseMeta | undefined;
    const exa = newClient((m) => (lastResponse = m));
    const stop = startHeartbeat(ctx, () => ({ polls, lastStatus, runId: input.runId }));
    try {
      for (;;) {
        let run: AgentRun;
        try {
          run = await exa.agent.runs.get(input.runId, { signal: ctx.cancellationSignal, timeout: 20_000, headers: integrationHeaders() });
        } catch (error) {
          throwIfCancelled(ctx);
          throw toApplicationFailure(classifyExaError(error, lastResponse), { operation: "agent.runs.get", remainingMs: remainingMs(ctx) });
        }
        polls++;
        lastStatus = run.status;
        ctx.heartbeat({ polls, lastStatus, runId: input.runId });
        if (TERMINAL.has(run.status)) {
          const snap = snapshot(run);
          if (snap.costDollars !== undefined) {
            deps.ledger.recordUsage(opKeyFor(workflowId, input), workflowId, snap.costDollars, lastResponse?.requestId);
          }
          deps.telemetry.emit({
            event: "exa.agent.finished",
            "temporal.workflow_id": workflowId,
            "exa.agent_run_id": run.id,
            status: run.status,
            stop_reason: run.stopReason,
            "exa.cost_dollars": snap.costDollars,
            polls,
          });
          if (run.status === "failed") {
            throw ApplicationFailure.create({
              type: ExaFailureType.AgentRunFailed,
              nonRetryable: true,
              message: `Agent run ${run.id} failed: ${run.error?.message ?? "no message"}`,
              details: [snap],
            });
          }
          return snap;
        }
        await ctx.sleep(input.pollSeconds * 1000); // throws CancelledFailure on cancel
      }
    } finally {
      stop();
    }
  }

  /** Cancels the run on Exa's side. Cancelling the local poll alone would leave it running and billing. */
  async function cancelAgentRun(input: { runId: string }): Promise<{ runId: string; status: string }> {
    let lastResponse: ResponseMeta | undefined;
    const exa = newClient((m) => (lastResponse = m));
    try {
      const run = await exa.agent.runs.cancel(input.runId, { timeout: 20_000, headers: integrationHeaders() });
      deps.telemetry.emit({ event: "exa.agent.cancelled", "exa.agent_run_id": input.runId, status: run.status });
      return { runId: input.runId, status: run.status };
    } catch (error) {
      const c = classifyExaError(error, lastResponse);
      // Already finished: nothing left to cancel.
      if (c.category === "invalid_request") {
        return { runId: input.runId, status: "already_terminal" };
      }
      throw toApplicationFailure(c, { operation: "agent.runs.cancel" });
    }
  }

  /** Finds a run whose create may have reached Exa even though no attempt saw the answer. */
  async function reconcileAgentRun(input: StartAgentRunInput): Promise<{ runId: string | null }> {
    const ctx = Context.current();
    const opKey = opKeyFor(workflowIdOf(ctx), { stepKey: input.stepKey, requestHash: stableHash(input.params) });
    const recorded = deps.ledger.get(opKey)?.external_id;
    if (recorded) return { runId: recorded };
    const found = await findRunByOpKey(newClient(() => {}), opKey, ctx.cancellationSignal);
    return { runId: found?.id ?? null };
  }

  return { startAgentRun, waitForAgentRun, cancelAgentRun, reconcileAgentRun };
}

async function findRunByOpKey(exa: ReturnType<typeof createExaClient>, opKey: string, signal: AbortSignal): Promise<AgentRun | undefined> {
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const list = await exa.agent.runs.list({ limit: 50, cursor }, { signal, timeout: 20_000, headers: integrationHeaders() });
    const hit = list.data.find((r) => (r.request as { metadata?: { exaTemporalOpKey?: string } } | undefined)?.metadata?.exaTemporalOpKey === opKey);
    if (hit) return hit;
    if (!list.hasMore || !list.nextCursor) return undefined;
    cursor = list.nextCursor;
  }
  return undefined;
}
