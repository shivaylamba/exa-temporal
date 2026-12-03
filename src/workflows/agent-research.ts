/**
 * Runs one Exa Agent research run to completion, durably.
 *
 * - The run is created once, even across worker crashes (see activities/agent.ts).
 * - Waiting survives worker restarts: a new worker resumes polling the same run ID.
 * - Cancelling the workflow cancels the run on Exa's side, not just the local poll.
 */
import {
  ActivityCancellationType,
  ApplicationFailure,
  CancellationScope,
  defineQuery,
  isCancellation,
  proxyActivities,
  setHandler,
  TimeoutFailure,
  ActivityFailure,
} from "@temporalio/workflow";
import type { Activities } from "../activities";
import { stableHash } from "../shared/research-plan";
import {
  NON_RETRYABLE_FAILURE_TYPES,
  type AgentResearchInput,
  type AgentResearchProgress,
  type AgentRunSnapshot,
  type StartAgentRunInput,
} from "../shared/types";

export const agentProgressQuery = defineQuery<AgentResearchProgress>("progress");

export interface AgentResearchResult extends AgentRunSnapshot {
  via: string;
  idempotencyKey: string;
}

export async function agentResearchWorkflow(input: AgentResearchInput): Promise<AgentResearchResult> {
  const progress: AgentResearchProgress = { stage: "starting", polls: 0 };
  setHandler(agentProgressQuery, () => progress);
  if (typeof input?.question !== "string" || input.question.trim().length < 3) {
    throw ApplicationFailure.nonRetryable("question must be a string of at least 3 characters", "InvalidResearchInput");
  }
  if (input.maxCostDollars !== undefined && input.maxCostDollars < 1) {
    // Exa rejects budgets under $1 with a 400; fail before spending a request on it.
    throw ApplicationFailure.nonRetryable("maxCostDollars must be at least 1 (Exa's minimum Agent budget)", "InvalidResearchInput");
  }
  const t = input.tuning ?? {};
  const maxWaitSeconds = input.maxWaitSeconds ?? 3600;
  const pollSeconds = input.pollSeconds ?? 5;

  const acts = proxyActivities<Activities>({
    startToCloseTimeout: "60s",
    heartbeatTimeout: `${t.heartbeatSeconds ?? 10}s`,
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { initialInterval: `${t.initialRetrySeconds ?? 1}s`, maximumAttempts: t.maxAttempts ?? 5, nonRetryableErrorTypes: NON_RETRYABLE_FAILURE_TYPES },
  });
  const waiter = proxyActivities<Activities>({
    startToCloseTimeout: `${maxWaitSeconds}s`,
    scheduleToCloseTimeout: `${maxWaitSeconds}s`,
    heartbeatTimeout: `${Math.max(t.heartbeatSeconds ?? 10, pollSeconds * 3)}s`,
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { initialInterval: `${t.initialRetrySeconds ?? 1}s`, maximumInterval: "30s", nonRetryableErrorTypes: NON_RETRYABLE_FAILURE_TYPES },
  });
  const cleanup = proxyActivities<Activities>({ startToCloseTimeout: "30s", retry: { maximumAttempts: 5 } });

  const start: StartAgentRunInput = {
    stepKey: "agent-run",
    requestTimeoutMs: t.requestTimeoutMs,
    params: {
      query: input.question,
      effort: input.effort ?? "minimal",
      budget: input.maxCostDollars !== undefined ? { maxCostDollars: input.maxCostDollars } : undefined,
      outputSchema: input.outputSchema,
      systemPrompt: input.systemPrompt,
    },
  };
  let runId: string | undefined;
  try {
    const started = await acts.startAgentRun(start);
    runId = started.runId;
    Object.assign(progress, { stage: "running", runId, via: started.via, lastStatus: started.status });
    const snap = await waiter.waitForAgentRun({ runId, stepKey: start.stepKey, requestHash: stableHash(start.params), pollSeconds });
    Object.assign(progress, { stage: "done", lastStatus: snap.status });
    return { ...snap, via: started.via, idempotencyKey: started.idempotencyKey };
  } catch (err) {
    const timedOut = err instanceof ActivityFailure && err.cause instanceof TimeoutFailure;
    if (isCancellation(err) || timedOut) {
      progress.stage = "cancelling";
      await CancellationScope.nonCancellable(async () => {
        // A create that was cancelled mid-flight may still have started a run; look for it before giving up.
        const id = runId ?? (await cleanup.reconcileAgentRun(start)).runId;
        if (id) {
          const r = await cleanup.cancelAgentRun({ runId: id });
          progress.runId = id;
          progress.lastStatus = r.status;
        }
      });
      progress.stage = "cancelled";
    } else {
      progress.stage = "failed";
    }
    throw err;
  }
}
