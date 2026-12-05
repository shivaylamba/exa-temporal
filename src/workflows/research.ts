/**
 * Durable research workflow: plan searches, search, deduplicate, fetch page
 * text, store evidence, write a cited report.
 *
 * Every network call is an activity. Temporal records each activity's result
 * in history, so after a worker crash the workflow replays to where it was
 * and runs only the steps that had not finished.
 */
import {
  ActivityCancellationType,
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  defineQuery,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  sleep,
} from "@temporalio/workflow";
import type { Activities } from "../activities";
import { legacyPlanQueries, mergeSources, planSearches, resolveLimits, InvalidResearchInput } from "../shared/research-plan";
import {
  ExaFailureType,
  NON_RETRYABLE_CLAUDE_TYPES,
  NON_RETRYABLE_FAILURE_TYPES,
  type ActivityTuning,
  type ResearchInput,
  type ResearchProgress,
  type ResearchResult,
  type ResearchStatus,
  type SearchActivityResult,
  type SourceRef,
  type StepProgress,
  type SummaryResult,
} from "../shared/types";

export const researchProgressQuery = defineQuery<ResearchProgress>("progress");

/** Failures that mean no later step can succeed either. */
const FATAL_TYPES = new Set<string>([ExaFailureType.Auth, ExaFailureType.Payment]);

function exaActivities(t: ActivityTuning, scheduleToCloseMs: number) {
  return proxyActivities<Activities>({
    startToCloseTimeout: `${t.searchStartToCloseSeconds ?? 60}s`,
    // Bounds retries too: no attempt starts after the research deadline.
    scheduleToCloseTimeout: Math.max(1000, scheduleToCloseMs),
    heartbeatTimeout: `${t.heartbeatSeconds ?? 10}s`,
    // Wait until the activity confirms it stopped, so "cancelled" in history means the HTTP request was aborted.
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: {
      initialInterval: `${t.initialRetrySeconds ?? 1}s`,
      backoffCoefficient: 2,
      maximumInterval: "30s",
      maximumAttempts: t.maxAttempts ?? 3,
      nonRetryableErrorTypes: NON_RETRYABLE_FAILURE_TYPES,
    },
  });
}

const local = proxyActivities<Activities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 5 },
});

/** One streaming Claude call. Heartbeats every second, so a dead worker is noticed in 30 s, not at the 3-minute timeout. */
const summarizer = proxyActivities<Activities>({
  startToCloseTimeout: "3m",
  heartbeatTimeout: "30s",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { initialInterval: "2s", backoffCoefficient: 2, maximumInterval: "60s", maximumAttempts: 3, nonRetryableErrorTypes: NON_RETRYABLE_CLAUDE_TYPES },
});

export async function researchWorkflow(input: ResearchInput): Promise<ResearchResult> {
  const progress: ResearchProgress = {
    stage: "validating",
    question: input?.question ?? "",
    steps: [],
    sourcesFound: 0,
    cost: { reportedDollars: 0, unknownCostRequests: 0 },
    reservedDollars: 0,
    budgetDollars: 0,
    notes: [],
  };
  setHandler(researchProgressQuery, () => progress);

  let limits: ReturnType<typeof resolveLimits>;
  try {
    limits = resolveLimits(input);
  } catch (e) {
    progress.stage = "failed";
    if (e instanceof InvalidResearchInput) throw ApplicationFailure.nonRetryable(e.message, "InvalidResearchInput");
    throw e;
  }
  progress.budgetDollars = limits.maxCostDollars;
  const tuning = input.tuning ?? {};
  // patched(): runs started before the search planner existed replay with the queries they recorded.
  const plan = patched("search-planner")
    ? planSearches(input.question, limits.maxQueries, Date.now(), input.queries)
    : legacyPlanQueries(input.question, limits.maxQueries, input.queries).map((query) => ({ query, angle: "", filters: {} }));
  const queries = plan.map((p) => (p.angle ? `${p.query} · ${p.angle}` : p.query));
  const deadlineAt = Date.now() + limits.maxDurationSeconds * 1000; // workflow time: deterministic on replay

  const searchSteps: StepProgress[] = plan.map((p, i) => ({
    key: `search:${i}`,
    kind: "search",
    label: `Search #${i + 1}: ${queries[i]}`,
    status: "pending",
  }));
  progress.steps.push(...searchSteps);

  const completed: Array<{ index: number; result: SearchActivityResult }> = [];
  let sources: SourceRef[] = [];
  let spent = 0;
  let budgetExhausted = false;
  let deadlineHit = false;
  let fatal: unknown;

  const reserve = (estimate: number) => {
    if (spent + progress.reservedDollars + estimate > limits.maxCostDollars + 1e-9) return false;
    progress.reservedDollars += estimate;
    return true;
  };
  const settle = (estimate: number, actual: number | undefined, interrupted: number) => {
    progress.reservedDollars = Math.max(0, progress.reservedDollars - estimate);
    // Unknown cost counts as the estimate: the budget must not assume an unanswered request was free.
    spent += (actual ?? estimate) + interrupted * estimate;
    if (actual !== undefined) progress.cost.reportedDollars = round(progress.cost.reportedDollars + actual);
    progress.cost.unknownCostRequests += interrupted;
  };

  const gather = async () => {
    progress.stage = "searching";
    let next = 0;
    const lane = async () => {
      while (next < plan.length && !fatal) {
        const index = next++;
        const step = searchSteps[index];
        const estimate = limits.estimatedSearchCostDollars;
        if (!reserve(estimate)) {
          step.status = "skipped_budget";
          budgetExhausted = true;
          continue;
        }
        step.status = "running";
        try {
          const result = await exaActivities(tuning, deadlineAt - Date.now()).searchActivity({
            stepKey: step.key,
            query: plan[index].query,
            numResults: limits.resultsPerQuery,
            filters: plan[index].filters,
            requestTimeoutMs: tuning.requestTimeoutMs,
          });
          settle(estimate, result.costDollars, result.interruptedAttempts);
          Object.assign(step, { status: "completed", requestId: result.requestId, costDollars: result.costDollars, fromLedger: result.fromLedger });
          completed.push({ index, result });
          progress.sourcesFound = mergeSources(completed, 1000).length;
        } catch (err) {
          settle(estimate, undefined, 0);
          if (isCancellation(err)) {
            step.status = "cancelled";
            throw err;
          }
          step.status = "failed";
          step.error = failureMessage(err);
          if (FATAL_TYPES.has(failureType(err) ?? "")) fatal = err;
        }
      }
    };
    // allSettled, not all: on cancellation every lane must finish cancelling before the partial report is written.
    const lanes = await Promise.allSettled(Array.from({ length: Math.min(limits.maxConcurrent, plan.length) }, lane));
    const rejected = lanes.find((l): l is PromiseRejectedResult => l.status === "rejected");
    if (rejected) throw rejected.reason;
    if (fatal) return;

    sources = mergeSources(completed, limits.maxSources);
    progress.sourcesFound = sources.length;

    if (limits.fetchContents && sources.length > 0) {
      progress.stage = "fetching_contents";
      const perUrl = limits.estimatedContentsCostPerUrlDollars;
      const remaining = limits.maxCostDollars - spent - progress.reservedDollars;
      const affordable = Math.min(sources.length, Math.floor((remaining + 1e-9) / perUrl));
      const step: StepProgress = { key: "contents", kind: "contents", label: `Page text for ${affordable} sources`, status: "pending" };
      progress.steps.push(step);
      if (affordable < sources.length) budgetExhausted = true;
      if (affordable === 0 || !reserve(affordable * perUrl)) {
        step.status = "skipped_budget";
      } else {
        step.status = "running";
        try {
          const r = await exaActivities(tuning, deadlineAt - Date.now()).getContentsActivity({
            stepKey: step.key,
            urls: sources.slice(0, affordable).map((s) => s.url),
            maxCharacters: limits.maxCharactersPerSource,
            requestTimeoutMs: tuning.requestTimeoutMs,
          });
          settle(affordable * perUrl, r.costDollars, r.interruptedAttempts);
          Object.assign(step, { status: "completed", requestId: r.requestId, costDollars: r.costDollars, fromLedger: r.fromLedger });
          if (r.failed.length) progress.notes.push(`Page text unavailable for ${r.failed.length} URL(s): ${r.failed.map((f) => `${f.url} (${f.error})`).join(", ")}`);
        } catch (err) {
          settle(affordable * perUrl, undefined, 0);
          if (isCancellation(err)) {
            step.status = "cancelled";
            throw err;
          }
          step.status = "failed";
          step.error = failureMessage(err);
          if (FATAL_TYPES.has(failureType(err) ?? "")) fatal = err;
        }
      }
    }
  };

  // Run the network stages in their own scope so the deadline can cancel them without cancelling the workflow.
  const scope = new CancellationScope();
  const gathering = scope.run(gather);
  void scope
    .run(() => sleep(Math.max(1, deadlineAt - Date.now())))
    .then(() => {
      deadlineHit = true;
      scope.cancel();
    })
    .catch(() => {});

  try {
    try {
      await gathering;
    } catch (err) {
      if (!(deadlineHit && isCancellation(err))) throw err;
    }
    scope.cancel(); // stops the deadline timer
    if (fatal) {
      progress.stage = "failed";
      throw ApplicationFailure.create({ type: failureType(fatal), nonRetryable: true, message: failureMessage(fatal), cause: fatal as Error });
    }
    if (completed.length === 0 && !budgetExhausted && !deadlineHit) {
      progress.stage = "failed";
      throw ApplicationFailure.nonRetryable(`All ${queries.length} searches failed: ${searchSteps.map((s) => s.error).join("; ")}`, "ResearchFailed");
    }
    if (sources.length === 0 && completed.length > 0) sources = mergeSources(completed, limits.maxSources);
    const status: ResearchStatus = deadlineHit
      ? "deadline_exceeded"
      : budgetExhausted
        ? "budget_exhausted"
        : progress.steps.some((s) => s.status === "failed")
          ? "completed_partial"
          : "completed";
    if (deadlineHit) progress.notes.push(`Stopped at the ${limits.maxDurationSeconds}s research deadline; the report uses what was gathered by then.`);
    if (budgetExhausted) progress.notes.push(`Stopped starting Exa calls at the $${limits.maxCostDollars} budget.`);
    return await finish(status);
  } catch (err) {
    if (isCancellation(err)) {
      // Keep what was paid for: store the evidence and a partial report even though the workflow was cancelled.
      progress.stage = "cancelled";
      await CancellationScope.nonCancellable(async () => {
        progress.notes.push("Cancelled. This report covers the steps that finished before cancellation.");
        await finish("cancelled", true);
      });
    }
    throw err;
  }

  async function finish(status: ResearchStatus, partial = false): Promise<ResearchResult> {
    const finalSources = partial ? mergeSources(completed, limits.maxSources) : sources;
    progress.stage = "persisting";
    await local.persistSources({ sources: finalSources });
    // patched(): histories recorded before this step existed replay without it.
    let summary: SummaryResult | undefined;
    if (patched("claude-summary") && !partial && input.summary !== false && finalSources.length > 0) {
      progress.stage = "summarizing";
      try {
        summary = await summarizer.summarizeEvidence({ question: input.question, sources: finalSources });
      } catch (err) {
        if (isCancellation(err)) throw err;
        // Not fatal: the extractive report stands on its own.
        progress.notes.push(`No Claude summary: ${failureType(err) ?? "error"}: ${failureMessage(err)}`);
      }
    }
    progress.stage = "reporting";
    const report = await local.writeReport({ question: input.question, queries, sources: finalSources, status, steps: progress.steps, notes: progress.notes, summary });
    progress.cost = report.cost;
    progress.stage = partial ? "cancelled" : "done";
    return {
      status,
      question: input.question,
      queries,
      sources: finalSources,
      reportPath: report.reportPath,
      reportMarkdown: report.reportMarkdown,
      cost: report.cost,
      steps: progress.steps,
      notes: progress.notes,
      ...(summary ? { summary } : {}),
    };
  }
}

function failureType(err: unknown): string | undefined {
  const cause = err instanceof ActivityFailure ? err.cause : err;
  return cause instanceof ApplicationFailure ? (cause.type ?? undefined) : undefined;
}

function failureMessage(err: unknown): string {
  const cause = err instanceof ActivityFailure && err.cause ? err.cause : err;
  return (cause as Error)?.message ?? String(cause);
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
