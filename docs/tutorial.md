# Tutorial: durable Exa research with Temporal

You have an app that calls Exa a few dozen times to answer one question: plan some queries, search, fetch page text, write it up. It works on your laptop. In production a deploy restarts the process halfway through a run, or a pod is evicted, and one of two things happens. Either the run is lost and the user waits for nothing, or your retry logic starts it again from the top and pays for every search a second time.

This tutorial builds the fix step by step, using the code in this repository. Each step says what goes wrong without it, what the code does, and how to see it work. It assumes you know TypeScript and have used Exa; it does not assume you know Temporal.

By the end you will have:

- Exa searches, page fetches and Agent runs running as Temporal activities;
- a research workflow that survives `kill -9` and finishes on another worker;
- retries that wait when they should and stop when they should;
- cancellation that closes the HTTP connection to Exa;
- an operation ledger that keeps a crash from paying for the same search twice;
- tests that kill real worker processes, without spending anything.

Time: about an hour to read and run. Cost: under $0.10 of Exa credit if you run the live demos.

## 0. Set up

Needs Node 22.5 or later (for `node:sqlite`) and the [Temporal CLI](https://docs.temporal.io/cli#install).

```bash
npm install
```

```bash
cp .env.example .env     # put your Exa key in EXA_API_KEY
```

```bash
npm run server           # terminal 1: Temporal dev server, UI on http://localhost:8233
```

```bash
npm run worker           # terminal 2
```

```bash
npm run research -- "how do teams make AI research agents reliable?"   # terminal 3
```

That runs the finished thing: three searches, one `/contents` call, a cited markdown report, about $0.03. Open the run in the Temporal UI and look at its Event History. Every Exa call is an `ActivityTaskScheduled` / `ActivityTaskCompleted` pair. That history is the whole idea: Temporal writes down the result of each step, so after a crash it can rebuild where the run was without running the steps again.

The rest of the tutorial takes that apart.

## 1. Put the Exa call in an activity

Temporal splits code in two. **Workflows** decide what happens next. They must be deterministic, because Temporal replays them from history after a crash, so they can't do I/O. **Activities** do the I/O: anything that talks to the network, the disk or the clock. Temporal records each activity's result, retries it when it fails, and times it out when it hangs.

An Exa search is an activity. The smallest useful version:

```typescript
import { Context } from "@temporalio/activity";
import Exa from "exa-js";

const exa = new Exa(process.env.EXA_API_KEY);

export async function searchActivity(input: { query: string }) {
  const response = await exa.search(
    input.query,
    { type: "auto", numResults: 5, contents: { highlights: true } },
    { signal: Context.current().cancellationSignal, headers: { "x-exa-integration": "temporal-typescript" } },
  );
  return { requestId: response.requestId, results: response.results.map((r) => ({ url: r.url, title: r.title, highlights: r.highlights })) };
}
```

Three choices already matter:

- **The key stays in the worker.** It is read from the environment, so it never appears in workflow inputs, which Temporal stores.
- **Return less than you get.** Activity results are stored in history and replayed on every recovery, and a payload is capped at 2 MB. Return highlights; put page text somewhere else (step 7 does).
- **Pass the cancellation signal.** Step 3 explains why that alone is not enough.

The real version is [`src/activities/search.ts`](../src/activities/search.ts). It wraps the call in `runExaStep` ([`src/activities/runtime.ts`](../src/activities/runtime.ts)), which adds the ledger, heartbeats, telemetry and error mapping from the next steps.

## 2. Decide which failures to retry

Temporal retries a failed activity by default, forever, with exponential backoff. That is right for a 503 and wrong for a 401: a bad key fails the same way on attempt 50 as on attempt 1, and each attempt is a request.

The PRD this repo was built from suggested `nonRetryableErrorTypes: ["InvalidRequest", "AuthenticationError"]`. Those strings match nothing exa-js throws, so the policy would never fire. Temporal matches on the `type` of an `ApplicationFailure`, so the activity has to throw one with a type you choose:

| What Exa returned | Failure type | Retried? |
|---|---|---|
| 401, 403 | `ExaAuthError` | no, and the workflow stops: nothing later can succeed |
| 402 | `ExaPaymentRequired` | no, workflow stops |
| 400, 404, 422 | `ExaInvalidRequest` | no; that step fails, others continue |
| 429 | `ExaRateLimited` | yes, after `Retry-After` |
| 5xx, timeout, network error | `ExaServerError`, `ExaTimeout`, `ExaNetworkError` | yes, with backoff |

[`src/lib/error-classifier.ts`](../src/lib/error-classifier.ts) does the mapping. Two details took a live API to find:

- **`ExaTimeoutError` extends `ExaError` with status 408.** Check for it first, or timeouts are classified by status code.
- **exa-js drops response headers**, so `Retry-After` is gone by the time you catch the error. The client is created with a custom `fetch` ([`src/lib/exa-client.ts`](../src/lib/exa-client.ts)) that records each response's status, request ID and `Retry-After`. The failure then carries `nextRetryDelay`, which tells Temporal when to try again. If `Retry-After` is later than the activity's deadline, retrying is pointless, so the failure is marked non-retryable.

The workflow lists the non-retryable types in its retry policy ([`src/workflows/research.ts`](../src/workflows/research.ts)):

```typescript
retry: {
  initialInterval: "1s",
  backoffCoefficient: 2,
  maximumInterval: "30s",
  maximumAttempts: 3,
  nonRetryableErrorTypes: NON_RETRYABLE_FAILURE_TYPES,
},
```

There is one retry layer, Temporal's. exa-js does not retry on its own; if your client library does, turn its retries off, or the two loops multiply.

**See it:** `npx vitest run tests/contract/research.test.ts -t "401"` checks that a 401 sends exactly one request. The `"Retry-After"` tests check that the second attempt waits.

## 3. Make cancellation reach the socket

A user cancels a research run. What should happen to the search in flight?

It should stop, and the connection to Exa should close. Getting there takes three things:

1. **Pass `Context.current().cancellationSignal` to exa-js** (step 1). When Temporal cancels the activity, the signal aborts the `fetch`.
2. **Rethrow Temporal's `CancelledFailure`.** exa-js throws its own `ExaAbortError` when the signal fires. If that escapes, Temporal sees an ordinary failure and may retry it. `runExaStep` checks `cancellationSignal.aborted` and rethrows the signal's reason instead.
3. **Heartbeat.** A running activity only learns it was cancelled in the reply to a heartbeat. `runExaStep` heartbeats every second. The worker throttles heartbeats to 80% of the heartbeat timeout, which for a 10 s timeout means a cancel can take 8 s to land, so the worker sets `maxHeartbeatThrottleInterval: "2s"` ([`src/worker.ts`](../src/worker.ts)).

The workflow uses `cancellationType: WAIT_CANCELLATION_COMPLETED`, so "cancelled" in history means the activity confirmed it stopped, not just that a cancel was sent.

**See it:** the test `"cancellation aborts the in-flight HTTP request"` makes the mock Exa server hang, cancels the workflow, and checks that the server sees the socket close within 5 seconds. Another test cancels during retry backoff and checks that no further attempt is sent.

## 4. Write the workflow

[`src/workflows/research.ts`](../src/workflows/research.ts) is ordinary async TypeScript that calls activities through `proxyActivities`. The interesting parts:

- **Bounded fan-out.** Searches run in `maxConcurrent` lanes that pull from a shared queue. Lanes are joined with `Promise.allSettled`, not `Promise.all`, so on cancellation every lane finishes cancelling before the partial report is written.
- **A budget that can't be overshot.** Before a search starts, its estimated cost is reserved. When it finishes, the reservation is replaced by what Exa reported. A search that never answered counts at its estimate: the budget must not assume an unanswered request was free. A search that would cross the budget is skipped as `skipped_budget`.
- **A deadline.** A cancellation scope wrapping the network stages is cancelled when `maxDurationSeconds` passes. In-flight calls are aborted (step 3), and the report is written from what came back.
- **Partial results survive cancellation.** On cancel, the workflow runs `finish()` inside `CancellationScope.nonCancellable`, so the sources it already paid for are stored and reported.
- **Progress as a query.** `defineQuery("progress")` lets the CLI show live progress without touching the run.
- **Workflow time.** `Date.now()` inside a workflow returns the time recorded in history, so the deadline is the same on replay.

Shared code that the workflow imports ([`src/shared/`](../src/shared)) is pure: no exa-js, no Node APIs. The workflow bundle would otherwise pull them into the deterministic sandbox.

## 5. Kill it

```bash
npm run demo:crash
```

The script starts a worker, starts a four-search research run, `SIGKILL`s the worker while search 3 is in flight, and starts a second worker. Output from a live run (full transcript in [`docs/transcripts/crash-demo-live.txt`](transcripts/crash-demo-live.txt)):

```
  worker A  search:0  attempt 1  ok   d415e3fa…  $0.007
  worker A  search:1  attempt 1  ok   f2df90e2…  $0.007
  worker B  search:2  attempt 2  ok   f8635dae…  $0.007  (1 earlier attempt interrupted)
  worker B  search:3  attempt 1  ok   85eeb2b1…  $0.007
  worker B  contents  attempt 1  ok   7140aa79…  $0.006

Cost reported by Exa: $0.0340 · requests with unknown cost (sent, never answered): 1
```

Searches 1 and 2 were not sent again: their results came back from history. Search 3 was retried, and the report says its first attempt may have been billed without an answer. How long recovery takes is set by two timeouts: the heartbeat timeout (how long until Temporal decides the activity's worker is gone) and the sticky-queue timeout (how long until another worker picks up the workflow). This repo sets both low for the demo.

## 6. Close the gap Temporal leaves

Temporal records an activity's result when the activity returns. Exa bills when it answers. Between those two moments, a few milliseconds, the work is paid for and not yet recorded. Kill the worker there and the retry pays again.

`/search` and `/contents` do not honour idempotency keys (tested: the same `Idempotency-Key` on two searches gave two request IDs), so the API can't close the gap. The **operation ledger** does ([`src/lib/operation-ledger.ts`](../src/lib/operation-ledger.ts)): a SQLite table keyed by `workflowId/stepKey/requestHash`. `runExaStep`:

1. opens an attempt row, and marks any attempt still open from a dead process as `interrupted` (its cost is unknown);
2. if the operation already succeeded, returns the stored result (`ledger_hit`) without a request;
3. otherwise calls Exa, and **writes the result to the ledger before returning**.

The window shrinks from "Exa answered → Temporal recorded" to "Exa answered → one SQLite write". It is still at-least-once, not exactly-once, and the docs say so ([`docs/architecture.md`](architecture.md)).

**See it:** `npm run demo:crash -- --after-answer` kills the worker right after the ledger write. The retry is a ledger hit. Or run the benchmark, which does the same three ways ([`benchmarks/results/live.md`](../benchmarks/results/live.md), real API, 6 searches):

| Scenario | Runner | Requests sent | Answered twice | Billed |
|---|---|---|---|---|
| Killed while search 4 is in flight | plain loop, rerun | 10 | 3 | $0.063 |
| | Temporal | 7 | 0 | $0.042 |
| | Temporal + ledger | 7 | 0 | $0.042 |
| Killed right after search 3 answered | plain loop, rerun | 9 | 3 | $0.063 |
| | Temporal | 7 | **1** | $0.049 |
| | Temporal + ledger | 6 | **0** | $0.042 |

The honest part: on a job this small, rerunning the plain loop is faster (1.4 s against 9.4 s, most of which is waiting out the timeouts in step 5). Durability pays off in cost, and in jobs long enough that starting over hurts.

## 7. Keep page text out of history

`/contents` returns full page text, often tens of kilobytes per URL. The contents activity writes it to an evidence store ([`src/lib/evidence-store.ts`](../src/lib/evidence-store.ts)) and returns only which URLs were stored. The report activity reads it back. History stays small, and replay after a crash doesn't re-download it from Temporal.

## 8. Exa Agent runs: create once, cancel on Exa's side

An Agent run is a long job on Exa's side: create it, poll it, read the answer. Two things go wrong under retries.

**Creating it twice.** If the create request times out, did Exa create the run? A blind retry may start a second one, billed separately. The `startAgentRun` activity ([`src/activities/agent.ts`](../src/activities/agent.ts)) tries, in order:

1. the ledger (a previous attempt recorded the run ID);
2. reconciliation: every run is created with `metadata.exaTemporalOpKey`, and `GET /agent/runs` echoes metadata, so a retry pages through recent runs looking for its key;
3. an `Idempotency-Key` header derived from the operation key. Exa's Agent API honours it, which closes the gap completely. It matches on the key alone, though: the same key with a different body silently returns the original run. Here the key includes a hash of the request, and the activity checks the echoed metadata.

**Orphaned runs.** Cancelling the workflow must cancel the run on Exa, or it keeps spending. The workflow catches cancellation and calls `cancelAgentRun` inside a non-cancellable scope. A cancelled run still bills what it used before the cancel (observed: $0.012).

Exa's minimum per-run budget is $1 (`budget.maxCostDollars`), so sub-dollar caps have to be enforced client-side; the workflow validates the minimum before sending.

```bash
npm run research -- agent "What changed in the Temporal TypeScript SDK 1.27?" --effort minimal
```

## 9. Test it without paying

Three layers, all in `npm test` (65 tests, no paid requests):

- **Unit** ([`tests/unit`](../tests/unit)): error classification, `Retry-After` parsing, redaction, hashing, ledger accounting.
- **Contract** ([`tests/contract`](../tests/contract)): the real workflows on a real local Temporal server (`TestWorkflowEnvironment.createLocal`) against a mock Exa API ([`src/testing/mock-exa.ts`](../src/testing/mock-exa.ts)) that can return any status, hang, or answer and then hang. The mock records when each client closed its socket, which is how the cancellation tests check the request really stopped.
- **Failure recovery** ([`tests/failure-recovery`](../tests/failure-recovery)): spawns workers as child processes and `SIGKILL`s them mid-search, after the ledger write, and while polling an Agent run.

One test fetches a completed workflow's history and replays it with `Worker.runReplayHistory`. If a code change makes the workflow non-deterministic, that test fails before production does. The Claude summary step added later shows the other half of that: it is wrapped in `patched("claude-summary")`, so runs that started before the step existed replay without it.

## 10. See what it did

Every Exa call writes one JSON line to `.data/telemetry.jsonl`: operation, attempt, outcome, HTTP status, request ID, cost, whether the cost is known, error type. Keys never appear (every message passes through redaction, and a test searches all history and telemetry for the key). Query text appears only with `EXA_TEMPORAL_LOG_QUERIES=1`.

For tracing, set an OTLP endpoint:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run worker
```

[`src/lib/otel.ts`](../src/lib/otel.ts) registers Temporal's `OpenTelemetryPlugin` on the worker and the CLI, so one research run is one trace: `StartWorkflow` → `RunWorkflow` → `RunActivity` → an `exa.search` span per request carrying the request ID, cost and outcome. `EXA_TEMPORAL_OTEL=console` prints spans instead.

## 11. Add a model

**A Claude-written summary.** With `ANTHROPIC_API_KEY` set on the worker, the research workflow adds a `summarizeEvidence` activity ([`src/activities/synthesis.ts`](../src/activities/synthesis.ts)). It sends the stored evidence as numbered sources to Claude Opus 5.5 through the official Anthropic SDK, streaming, with the SDK's own retries off (Temporal retries) and server-side refusal fallbacks on. Citations to sources that don't exist are removed; a summary that cites nothing is discarded; a refusal or a 401 is not retried, and the extractive report ships without a summary. The call goes through the same ledger, so a crash after Claude answers doesn't pay for the summary twice.

**A tool-calling agent.** [`examples/ai-sdk`](../examples/ai-sdk) runs a Vercel AI SDK `generateText` agent as a workflow through `@temporalio/vercel-ai-sdk`. Each model call is an `invokeModel` activity; the agent's `exaSearch` tool calls this repo's `searchActivity`, so it gets the ledger, the error mapping and cancellation for free. A live run is in [`docs/transcripts/ai-sdk-live.txt`](transcripts/ai-sdk-live.txt).

## Take it into your app

The checklist, in the order the steps above found it:

- [ ] Every Exa call is an activity; workflows import nothing that does I/O.
- [ ] The key is read in the worker; nothing secret goes into workflow inputs or failures.
- [ ] Activities throw `ApplicationFailure` with explicit types; the retry policy lists the non-retryable ones.
- [ ] `Retry-After` is read (custom `fetch`) and passed as `nextRetryDelay`.
- [ ] `cancellationSignal` goes to exa-js; `CancelledFailure` is rethrown; activities heartbeat; the worker caps heartbeat throttling.
- [ ] Page text goes to your own store, not activity results.
- [ ] Paid, non-idempotent calls go through a ledger written before the activity returns.
- [ ] Agent runs carry an `Idempotency-Key` and metadata, and are cancelled on Exa when the workflow is.
- [ ] Budgets reserve before a call and count unanswered calls at their estimate.
- [ ] A replay test runs against recorded history in CI.
