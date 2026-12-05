# exa-temporal

[![CI](https://github.com/shivaylamba/exa-temporal/actions/workflows/ci.yml/badge.svg)](https://github.com/shivaylamba/exa-temporal/actions/workflows/ci.yml)

Durable Exa search and research workflows on [Temporal](https://temporal.io). Kill the worker halfway through a research run, start a new one, and the run finishes. Searches that had finished are not sent again, the search that was in flight is retried, and the cost report says which requests may have been billed without an answer.

This is a reference integration built from the PRD ([`docs/PRD-status.md`](docs/PRD-status.md) maps each requirement to what was built). It is an application you clone and adapt, not a new SDK package. It uses the official [`exa-js`](https://github.com/exa-labs/exa-js) SDK and the Temporal TypeScript SDK.

```
npm run demo:crash        # against the real Exa API, about $0.04
```

```
+  0.2s  workflow demo-research-… started: 4 searches, then page text, then report
+  4.1s    ✓ Search #1: durable execution for long-running AI agents (d415e3fa…, $0.007)
+  5.0s    ✓ Search #2: Temporal activity heartbeats and cancellation (f2df90e2…, $0.007)
+  5.0s  ✗ worker A killed with SIGKILL while search 3 is in flight
+  6.6s  worker B started (pid 11850)
+ 18.0s  workflow finished: completed, 6 sources

  worker A  search:0  attempt 1  ok   d415e3fadcd4eb33edc723700f0f4b5f  $0.007
  worker A  search:1  attempt 1  ok   f2df90e2ef810841c44ff88a6bb00ac9  $0.007
  worker B  search:2  attempt 2  ok   f8635dae0e0b038f0255cca6e88c6543  $0.007  (1 earlier attempt interrupted)
  worker B  search:3  attempt 1  ok   85eeb2b197fe4e8c092267d4ab514d84  $0.007
  worker B  contents  attempt 1  ok   7140aa791ed03a41cea3f6811575706d  $0.006

Cost reported by Exa: $0.0340 · requests with unknown cost (sent, never answered): 1
```

Full transcripts from the live API: [`docs/transcripts/`](docs/transcripts). The report it wrote: [`docs/examples/live-report.md`](docs/examples/live-report.md).

## What it does

| | |
|---|---|
| **Durable research workflow** | Plans searches, runs them on Exa as activities (bounded concurrency), deduplicates sources, fetches page text with one `/contents` call, stores evidence, and writes a cited markdown report. |
| **Search planning with Exa parameters** | Every search sends the question itself with an `objective` saying what it is for, and the searches differ by Exa parameters: the whole web, published in the last 12 months, `news`, `publication`, `personal site`. No words are added to the question. |
| **Crash recovery** | Completed steps come back from Temporal history on replay; the in-flight step is retried on another worker. |
| **Operation ledger** | Closes the gap Temporal leaves: if a worker dies *after* Exa answered but *before* Temporal recorded it, the retry gets the stored answer instead of paying again. |
| **Exa Agent runs** | Created once even across crashes and timeouts (ledger → reconcile by metadata → `Idempotency-Key`), polled durably, and cancelled **on Exa's side** when the workflow is cancelled. |
| **Typed, bounded retries** | One retry layer (Temporal). 401/403/402/4xx fail immediately; 429 waits for `Retry-After`; 5xx, timeouts and network errors back off. |
| **Cancellation that reaches the socket** | Temporal's cancellation signal is passed to exa-js, so cancelling a workflow aborts the HTTP request. Tests check the mock server sees the connection close. |
| **Budgets and deadlines** | Cost is reserved before each call starts and settled with what Exa reports; a research deadline stops the network stages and still writes a report. |
| **Attribution and telemetry** | `x-exa-integration: temporal-typescript` on every request; one structured record per Exa call (attempt, outcome, status, request ID, cost, error type) with no keys, queries or page text. |
| **OpenTelemetry** | Optional. One trace per run: Temporal's spans from the CLI through the workflow and activities, plus an `exa.<operation>` span per request. |
| **Claude summary** | Optional. With `ANTHROPIC_API_KEY` on the worker, Claude Opus 5.5 writes a summary of the evidence at the top of the report, citing the same numbered sources; bad citations are removed. |
| **Vercel AI SDK agent** | [`examples/ai-sdk`](examples/ai-sdk): a `generateText` agent whose `exaSearch` tool is this repo's search activity. A shorter version is proposed for Temporal's AI Cookbook in [temporalio/ai-cookbook#290](https://github.com/temporalio/ai-cookbook/pull/290). |

## Quickstart

Needs Node 22.5+ and the [Temporal CLI](https://docs.temporal.io/cli#install) (`brew install temporal`, or the download page).

```bash
git clone https://github.com/shivaylamba/exa-temporal && cd exa-temporal
```

```bash
npm install
```

```bash
cp .env.example .env    # then put your key in EXA_API_KEY
```

```bash
npm run server          # terminal 1: Temporal dev server, UI at http://localhost:8233
```

```bash
npm run worker          # terminal 2
```

```bash
npm run research -- "how do teams make AI research agents reliable?"   # terminal 3
```

The CLI prints progress while it runs, then the report, and a link to the run in the Temporal UI. Then try:

```bash
npm run research -- "..." --max-queries 5 --max-cost 0.05 --max-seconds 120
```

```bash
npm run research -- agent "What changed in the Temporal TypeScript SDK 1.27?" --effort minimal
```

```bash
npm run research -- status <workflowId>
```

```bash
npm run research -- cancel <workflowId>
```

**The crash demo by hand:** start a research run, `Ctrl-C` (or `kill -9`) the worker while it is searching, start `npm run worker` again, and watch the same workflow finish. `npm run demo:crash` does this for you and prints what each call did. Add `-- --after-answer` for the ledger case, or `-- --mock` to run it offline.

**Step by step:** [`docs/tutorial.md`](docs/tutorial.md) builds the whole thing up from a single activity, with what goes wrong at each step without it.

**Offline:** `npm run mock` starts a fake Exa API on port 18990; run the worker with `EXA_BASE_URL=http://127.0.0.1:18990 EXA_API_KEY=anything`.

## Architecture

```mermaid
flowchart LR
  CLI[Research CLI / your app] -->|start, query progress, cancel| T[(Temporal service<br/>history, timers, retries)]
  T <--> W[Worker]
  subgraph W[Worker process]
    WF[researchWorkflow<br/>agentResearchWorkflow<br/><i>deterministic, no I/O</i>]
    A[Activities<br/>searchActivity · getContentsActivity<br/>startAgentRun · waitForAgentRun · cancelAgentRun<br/>persistSources · summarizeEvidence · writeReport]
    WF -->|schedules| A
  end
  A -->|exa-js + signal, timeout,<br/>x-exa-integration| EXA[Exa API<br/>/search /contents /agent/runs]
  A --> L[(Operation ledger<br/>SQLite)]
  A --> E[(Evidence store<br/>sources, page text, reports)]
  A --> O[telemetry.jsonl / OTel spans]
  A -.->|optional summary| C[Claude API]
```

More detail, including what is and is not exactly-once: [`docs/architecture.md`](docs/architecture.md).

## Reliability, measured

`npm run bench` runs the same job three ways and kills it at the same point. Against the live API (`npm run bench -- --live`, 6 searches, [results](benchmarks/results/live.md)):

| Scenario | Runner | Requests sent | Answered twice | Billed | Unknown cost |
|---|---|---|---|---|---|
| A: killed while search 4 is in flight | plain async loop, rerun | 10 | 3 | $0.063 | 1 |
| | Temporal | 7 | 0 | $0.042 | 1 |
| | Temporal + ledger | 7 | 0 | $0.042 | 1 |
| B: killed right after search 3 answered | plain async loop, rerun | 9 | 3 | $0.063 | 0 |
| | Temporal | 7 | **1** | $0.049 | 0 |
| | Temporal + ledger | 6 | **0** | $0.042 | 0 |

Against the mock API (8 searches at 400 ms each, [results](benchmarks/results/mock.md)):

| Scenario | Runner | Requests sent | Answered twice | Billed | Unknown cost | Finished |
|---|---|---|---|---|---|---|
| A: killed while search 5 is in flight | plain async loop, rerun | 13 | 4 | $0.060 | 1 | yes |
| | Temporal | 9 | 0 | $0.040 | 1 | yes |
| | Temporal + ledger | 9 | 0 | $0.040 | 1 | yes |
| B: killed right after search 4 answered | plain async loop, rerun | 12 | 4 | $0.060 | 0 | yes |
| | Temporal | 9 | **1** | $0.045 | 0 | yes |
| | Temporal + ledger | 8 | **0** | $0.040 | 0 | yes |

Two honest notes. Scenario B is why the ledger exists: Temporal on its own records an activity's result only when the activity returns, so a crash in that window pays for the search again. And on a job this small, rerunning the plain loop is *faster* (live: 1.4 s against 9.4 s; mock: 3 s against 10 s for Temporal, which includes starting a new worker process and waiting out the 2 s heartbeat timeout and the 5 s sticky-queue timeout). Durability pays off in cost and in jobs long enough that redoing them hurts; with a second worker already running, recovery is just the heartbeat timeout.

## Behaviour reference

| Situation | What happens |
|---|---|
| 401 / 403 | `ExaAuthError`, not retried, workflow fails (no later step can succeed) |
| 402 | `ExaPaymentRequired`, not retried, workflow fails |
| 400 / 404 / 422 | `ExaInvalidRequest`, not retried; that step is marked failed, the rest continue |
| 429 | `ExaRateLimited`; next attempt waits `Retry-After` (read from the response header); not retried if `Retry-After` is past the deadline |
| 5xx, SDK timeout, network error | Retried with backoff (1 s, ×2, max 30 s, 3 attempts); counted as unknown cost |
| Workflow cancelled | Activities get cancellation with their next heartbeat to the server (the worker caps heartbeat throttling at 2 s); exa-js aborts the request; no new attempts; partial evidence and a report are still written; Agent runs are cancelled on Exa |
| Cancelled during retry backoff | No further attempts |
| Worker killed | Activity times out on heartbeat (10 s default), retried on another worker; finished steps are replayed from history |
| Budget reached | Steps that would pass it are `skipped_budget`; status `budget_exhausted` |
| Deadline reached | In-flight calls cancelled; status `deadline_exceeded`; report from what was gathered |

## Tests

```bash
npm test       # 66 tests, no paid requests, about 2 minutes
```

| Suite | What it checks |
|---|---|
| `tests/unit` | error classification, Retry-After parsing, redaction, URL normalisation and ranking, stable hashing, ledger accounting |
| `tests/contract/research.test.ts` | the workflow on a real local Temporal server against the mock API: happy path, attribution headers, no secrets in history or telemetry, 401 fail-fast, 503 retry, 429 Retry-After, Retry-After past deadline, cancellation mid-request and during backoff, budget, deadline, input validation, progress query, replay determinism |
| `tests/contract/agent.test.ts` | Agent runs: single create, $1 minimum budget, late answer reconciled by metadata, deduplicated by Idempotency-Key, `ledger-only` mode refuses an ambiguous create, server-side cancel, cancel during create |
| `tests/contract/summary.test.ts` | Claude summary against a mock Messages API (server-sent events): request shape, citation check, fallback model reported, refusal and 401 not retried, 429 `Retry-After`, 529 retried, ledger reuse |
| `tests/contract/tracing.test.ts` | one trace from `StartWorkflow` to each `exa.*` span, with no query text or key on spans |
| `tests/contract/ai-sdk.test.ts` | the AI SDK example with the AI SDK's mock model: activity order in history, search cap, replay without calling the model |
| `tests/failure-recovery` | SIGKILLs real worker processes: mid-run, after-answer-before-record (ledger), and while polling an Agent run |

CI (`.github/workflows/ci.yml`) runs them on Node 22 and 24 against exa-js 2.29.0 and latest. A manual workflow run can add a live smoke test using the `EXA_API_KEY` secret.

## Configuration

| Variable | Default | |
|---|---|---|
| `EXA_API_KEY` | | required |
| `TEMPORAL_ADDRESS` | `localhost:7233` | |
| `EXA_TEMPORAL_TASK_QUEUE` | `exa-research` | |
| `EXA_TEMPORAL_DATA_DIR` | `.data` | ledger + evidence (SQLite), reports, telemetry |
| `EXA_TEMPORAL_MAX_CONCURRENT` | `4` | Exa activities at once per worker |
| `EXA_BASE_URL` | Exa | point at the mock |
| `EXA_TEMPORAL_AGENT_IDEMPOTENCY` | `header` | `ledger-only`: no Idempotency-Key; ambiguous creates fail instead |
| `EXA_TEMPORAL_LOG` / `EXA_TEMPORAL_LOG_QUERIES` | `info` / `0` | `silent`; `1` adds query text to local logs |
| `ANTHROPIC_API_KEY` | | turns on the Claude summary (or `ant auth login` and `EXA_TEMPORAL_SUMMARY=claude`) |
| `EXA_TEMPORAL_SUMMARY` | `auto` | `auto`: on when Anthropic credentials are set; `claude`; `off` |
| `EXA_TEMPORAL_SUMMARY_MODEL` / `_EFFORT` | `claude-opus-5-5` / `medium` | |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | | turns on tracing over OTLP/HTTP; `EXA_TEMPORAL_OTEL=console` prints spans instead |

## Security and cost

- The key is read from the environment and never written to workflow history, failures, logs or telemetry. Every failure message passes through redaction; a test checks the whole history and telemetry for the key.
- Telemetry contains no query text or page content unless you set `EXA_TEMPORAL_LOG_QUERIES=1`, and stays on local disk.
- `npm audit` reports 12 advisories (2 high), all in OpenTelemetry 1.x packages that `@temporalio/interceptors-opentelemetry` 1.27.0 (the latest) depends on, including a baggage-propagation memory issue and a Jaeger-propagator crash on malformed headers. They are loaded only when tracing is turned on (`src/lib/otel.ts` is imported lazily; the always-loaded span helper uses only `@opentelemetry/api`, which is not affected). Upgrade when Temporal moves the interceptor to OpenTelemetry 2.x.
- Page text goes to the evidence store, not workflow history (history is stored by Temporal and replayed on every recovery).
- The Claude summary sends Exa's highlights and clipped page text to Anthropic. It is off unless Anthropic credentials are set on the worker; `EXA_TEMPORAL_SUMMARY=off` or `summary: false` per run turns it off. Spans carry metadata only.
- Cost: a 3-query research run with page text costs about $0.03 on the live API. The optional Claude summary adds roughly $0.03 to $0.08 at Claude Opus 5.5 list price (about 10k input tokens for 8 sources, plus thinking and output), reported separately in the report. Every run has a budget (default $0.10). Agent runs carry a server-side `budget.maxCostDollars` (Exa's minimum is $1).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `EXA_API_KEY is not set` | `cp .env.example .env`, fill in the existing `EXA_API_KEY=` line (don't add a second one), then **restart the worker**. Searches run in the worker, which reads `.env` only when it starts, so `export` in the CLI's terminal has no effect |
| CLI hangs at `started …` | No worker on the task queue: run `npm run worker` (same `EXA_TEMPORAL_TASK_QUEUE`) |
| `Failed to connect … 7233` | Start `npm run server` |
| Workflow fails `ExaAuthError` | Wrong or revoked key; it is not retried by design |
| `fetch failed` behind a corporate proxy | Node's fetch ignores `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` (Node 22.21+/24) |
| Tests try to download Temporal | Set `TEMPORAL_CLI_PATH` to your `temporal` binary, or put it on `PATH` |

## Layout

```
src/
  activities/   search.ts contents.ts agent.ts synthesis.ts runtime.ts (ledger + heartbeat + cancellation wrapper)
  workflows/    research.ts agent-research.ts
  lib/          exa-client.ts error-classifier.ts operation-ledger.ts evidence-store.ts telemetry.ts redact.ts db.ts faults.ts
                claude-summary.ts otel.ts exa-span.ts
  shared/       types.ts research-plan.ts (pure: imported by workflows)
  testing/      mock-exa.ts mock-anthropic.ts
  worker.ts cli.ts
tests/          unit/ contract/ failure-recovery/ helpers/
benchmarks/     run.ts baseline.ts results/
examples/ai-sdk/  Vercel AI SDK agent with an Exa tool
scripts/        crash-demo.ts
docs/           tutorial.md validation.md tester-brief.md architecture.md attribution.md findings.md PRD-status.md cookbook/ transcripts/ examples/
```
