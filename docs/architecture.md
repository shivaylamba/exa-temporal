# Architecture

## The rule everything follows

Workflow code (`src/workflows/`) decides *what* to do and is replayed from history after every crash, so it does no I/O, reads no clock but Temporal's, and uses no randomness. Everything that touches the network or disk is an activity (`src/activities/`). The pure helpers the workflow uses (query planning, URL normalisation, ranking, hashing) live in `src/shared/` and are unit-tested on their own.

## What "durable" means here, precisely

| Situation | Result |
|---|---|
| Worker dies **between** steps | Nothing is repeated. Finished activities are in history; replay returns their results without running them. |
| Worker dies **while a request is in flight** | That step runs again on another worker after the heartbeat timeout. The first request may have been served and billed; it is recorded as *unknown cost*. |
| Worker dies **after Exa answered, before Temporal recorded it** | Temporal runs the activity again. The ledger already has the answer, so the retry returns it without a request. |
| Worker dies **between Exa answering and the ledger write** (a few ms) | Paid twice for `/search` and `/contents`. Only a provider-side idempotency key closes this; Exa's Agent API has one, `/search` does not. |

So: steps are **at-least-once**, and the ledger turns most re-executions of paid calls into lookups. Nothing here claims exactly-once for an API that does not support it.

## One activity call, step by step (`src/activities/runtime.ts`)

1. Build the operation key: `workflowId / stepKey / hash(request)`. Including the request hash means a changed request (after a workflow reset with new input, say) never reuses an old answer.
2. `ledger.begin()`: registers the operation, opens an attempt row, and closes any attempt a dead process left open as `interrupted` (cost unknown).
3. If the operation already `succeeded` → return the stored result (`ledger_hit`).
4. Start heartbeating every second. Heartbeats are how Temporal delivers cancellation to an activity, and how it notices a dead worker.
5. Call exa-js with `signal: Context.current().cancellationSignal`, a per-request `timeout`, and the attribution header.
6. On success: write the ledger **first**, then telemetry, then return.
7. On cancellation: rethrow Temporal's own `CancelledFailure` (not exa-js's `AbortError`), so Temporal records the activity as cancelled rather than failed and does not retry it.
8. On error: classify, redact, and throw an `ApplicationFailure` whose `type` the retry policy matches (`nonRetryableErrorTypes`) and whose `nextRetryDelay` carries `Retry-After`.

Why a custom `fetch`: exa-js's `ExaError` keeps status, request ID and tag, but not response headers, so `Retry-After` would be lost. `createExaClient()` wraps `fetch` to record status, `x-request-id` and `Retry-After` per response.

There is exactly one retry layer. exa-js does not retry, and the activities do not loop; Temporal schedules every retry, which is what makes cancellation during backoff and the deadline work.

## Research workflow (`src/workflows/research.ts`)

```
validate limits ─► plan searches ─► search lanes (maxConcurrent) ─► merge + rank ─► /contents ─► persist ─► report
                                     │  reserve estimated cost before each call, settle with reported cost
                                     └─ deadline timer cancels this scope; the report is still written
```

- **Search plan.** `planSearches` (`src/shared/research-plan.ts`) is pure and uses workflow time, so a replay plans the same searches. Each search sends the question unchanged, since Exa's search takes natural-language queries, plus an `objective` that says what the search is for. Searches 2 to 5 add one Exa parameter each: `startPublishedDate` 12 months back, `category: "news"`, `category: "publication"`, `category: "personal site"`. More than 5 are never planned; pass `queries` to choose your own. Filters are part of the ledger's request hash. Runs started before the planner changed replay with the old query list (`patched("search-planner")`).
- **Budget.** Before a call starts, its estimated cost is reserved; when it finishes, the reservation is replaced by the cost Exa reported (or kept, if the cost is unknown). A call that would take known + reserved spend past the limit is skipped, so concurrent calls cannot overshoot by more than estimation error.
- **Deadline.** The network stages run in their own `CancellationScope`. A durable timer cancels that scope at the deadline; in-flight requests are aborted, and the workflow writes a report from what it has, with status `deadline_exceeded`. Activities also get `scheduleToCloseTimeout` = time left, so no retry starts after the deadline.
- **Cancellation.** Activities use `WAIT_CANCELLATION_COMPLETED`, so the workflow continues only once each activity confirms it stopped, and "cancelled" in history means the request really was aborted. The workflow then stores the partial evidence in a non-cancellable scope before ending as cancelled.
- **Failures.** Auth and payment failures fail the workflow (nothing else will work). Other step failures are recorded and the rest continue (`completed_partial`). All searches failing fails the workflow.
- **History size.** Page text goes to the evidence store; activities return counts and URLs. Temporal caps payloads at 2 MB and replays the whole history on recovery.

## Agent runs (`src/workflows/agent-research.ts`, `src/activities/agent.ts`)

Creating a run starts paid work on Exa's side, so `startAgentRun` checks, in order:

1. **Ledger.** A run ID was recorded → reuse it.
2. **Reconcile.** An earlier attempt sent the create and never saw the answer → `GET /agent/runs`, find the run whose `request.metadata.exaTemporalOpKey` is this operation key, adopt it. (Verified live: Exa echoes `metadata` in list results.)
3. **`Idempotency-Key`.** The create is sent with a key derived from the operation key. Exa's Agent API returns the existing run when the key repeats (verified live). It matches on the key alone and returns the original run even for a different body, which is why the key includes the request hash and the activity checks the echoed metadata.

With `EXA_TEMPORAL_AGENT_IDEMPOTENCY=ledger-only`, step 3 is off, and an attempt that cannot reconcile fails with `ExaAmbiguousOperation` rather than create a possible duplicate. That is the behaviour to use against an API with no idempotency support.

`waitForAgentRun` polls with heartbeats; the poll count rides in heartbeat details, so a new worker resumes with the same run ID. Cancelling the workflow (or the wait timing out) runs `cancelAgentRun` in a non-cancellable scope: cancelling the local poll alone would leave the run going and billing. If the cancel lands while the create is in flight, the workflow first reconciles to find the run that create may have started.

## Storage

`src/lib/db.ts` opens one SQLite file (Node's built-in `node:sqlite`) with `operations`, `attempts`, `sources`, `documents` and `runs`. It suits one worker host. With several hosts, every worker that can retry an activity must see the same ledger: move these tables to Postgres (or any shared store) behind the same `OperationLedger` / `EvidenceStore` interfaces.

## Telemetry

One `exa.call` record per activity attempt in `<dataDir>/telemetry.jsonl`:
`temporal.workflow_id`, `temporal.activity_id`, `temporal.attempt`, `exa.integration`, `exa.integration_version`, `exa.operation`, `exa.step_key`, `outcome` (`ok` / `error` / `cancelled` / `ledger_hit`), `http.response.status_code`, `exa.request_id`, `exa.cost_dollars`, `exa.cost_status` (`reported` / `unknown` / `none`), `error.type`, `error.retryable`, `duration_ms`. Names follow OpenTelemetry conventions where one exists, so the same fields can become span attributes (Temporal ships `@temporalio/interceptors-opentelemetry` for the workflow and activity spans; wiring it in is listed as not done in `PRD-status.md`).

## Optional parts added later

- **Claude summary** (`summarizeEvidence`, `src/activities/synthesis.ts`). Runs after the evidence is stored, before the report. Same ledger as the Exa calls (kind `llm.claude.messages`, kept out of the Exa cost summary), its own retry policy (3 attempts; auth, invalid request, refusal and uncited output are not retried), and a 30 s heartbeat timeout around one streaming call. Failure is never fatal: the extractive report ships with a note. The step is behind `patched("claude-summary")`, so runs started before it existed replay without it. Not run on cancellation.
- **Tracing** (`src/lib/otel.ts`, `src/lib/exa-span.ts`). Temporal's `OpenTelemetryPlugin` propagates context from the client through workflow and activity spans; workflow spans leave the sandbox through a sink. Each Exa request gets a CLIENT span under its activity span. With no tracer provider registered the span helper is a no-op.
- **AI SDK example** (`examples/ai-sdk`). A separate worker and task queue (`exa-ai-sdk`), because `AiSdkPlugin` registers its own activities (`invokeModel`, …) and needs its workflow modules in the bundle. It reuses `createActivities`, so the agent's searches get the ledger and error mapping.
