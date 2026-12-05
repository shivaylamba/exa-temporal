# PRD requirements: status

✅ built and tested · 🟡 partly · ⬜ not done

## Functional requirements

| ID | Requirement | Status | Where / evidence |
|---|---|---|---|
| FR-01 | Exa client from secure environment config | ✅ | `src/lib/exa-client.ts`; key from env, registered for redaction |
| FR-02 | Exa Search as a Temporal Activity | ✅ | `src/activities/search.ts` |
| FR-03 | Contents for known URLs | ✅ | `src/activities/contents.ts` (text to evidence store, not history) |
| FR-04 | Completed results reused on replay | ✅ | `replays deterministically…` test; crash test asserts finished searches sent once |
| FR-05 | Resume after worker restart | ✅ | `tests/failure-recovery`: SIGKILL mid-run; live transcript |
| FR-06 | Retryable vs non-retryable classification | ✅ | `src/lib/error-classifier.ts`, 11 unit cases, 401/503/429 contract tests |
| FR-07 | Cancellation reaches the HTTP request | ✅ | mock sees the socket close; during backoff no new attempt |
| FR-08 | URLs, highlights, request IDs, cost preserved | ✅ | evidence store + report table; cost split reported/unknown |
| FR-09 | Integration identifier on requests | ✅ | `x-exa-integration: temporal-typescript`, asserted on every request |
| FR-10 | Progress and status | ✅ | `progress` query; CLI `status`; Temporal UI |
| FR-11 | Create and track Agent runs | ✅ | `agentResearchWorkflow` |
| FR-12 | Resume polling with recorded run ID | ✅ | crash test: new worker polls the same run, one create |
| FR-13 | Workflow and research budgets | ✅ | cost reservation, deadline, query/source/concurrency caps; Agent server-side budget |
| FR-14 | Structured, cited report | ✅ | Extractive markdown with numbered citations and provenance table; optional Claude-written summary on top (`summarizeEvidence`), citations checked against the sources |

## P1 items

| Item | Status |
|---|---|
| Agent create / poll / cancel | ✅ including server-side cancel and cancel-during-create |
| Configurable budgets | ✅ |
| LLM-generated report | ✅ `summarizeEvidence`: official Anthropic SDK, Claude Opus 5.5, streaming, server-side refusal fallbacks, ledger-backed; 9 contract tests against a mock Messages API; run against the live Claude API on 2026-12-05 (see `docs/validation.md`) |
| OpenTelemetry | ✅ Temporal `OpenTelemetryPlugin` on worker and CLI + an `exa.<operation>` span per request; OTLP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; tested with an in-memory exporter |
| Evidence persistence | ✅ SQLite; production needs a shared store (see architecture.md) |
| Vercel AI SDK example | ✅ `examples/ai-sdk`: `@temporalio/vercel-ai-sdk` agent with an `exaSearch` tool; mock-model test with replay; live run in `docs/transcripts/ai-sdk-live.txt` |

## Reliability requirements (§8)

| Requirement | Status |
|---|---|
| Temporal as the only retry layer | ✅ exa-js doesn't retry; activities don't loop |
| Auth / invalid request non-retryable | ✅ |
| Rate limits respect retry guidance and remaining budget | ✅ `Retry-After` → `nextRetryDelay`; not retried when past the deadline |
| Heartbeats so cancellation is delivered | ✅ every 1 s |
| Explicit provider-side Agent cancel | ✅ |
| Operation ledger | ✅ `src/lib/operation-ledger.ts`; benchmark scenario B |
| Record run IDs immediately; resume, don't recreate | ✅ |
| Verify idempotency key support | ✅ verified live: Agent yes (key-only matching), search no; see findings.md |
| Surface uncertain state instead of blind re-create | ✅ `ExaAmbiguousOperation` in `ledger-only` mode |
| Reported vs estimated vs unknown cost | ✅ per attempt `cost_status` |

## Testing requirements (§12)

All listed cases have a test, except: secret redaction is tested on failures, history and telemetry (not on Temporal's own server logs). CI runs everything without paid requests; the live smoke test is a manual workflow input.

## Deliverables (§13)

| # | Deliverable | Status |
|---|---|---|
| 1 | Reference repository | ✅ (local; not yet pushed) |
| 2 | Activities and workflow | ✅ |
| 3 | Research CLI with progress | ✅ |
| 4 | Reliability and compatibility tests | ✅ 66 tests; CI matrix Node 22/24 × exa-js 2.29.0/latest |
| 5 | Architecture docs | ✅ |
| 6 | Benchmark | ✅ mock and live results committed (`benchmarks/results/`) |
| 7 | Attribution and KPI spec | ✅ `docs/attribution.md` |
| 8 | Tutorial | ✅ `docs/tutorial.md` |
| 9 | Temporal AI Cookbook contribution | ✅ recipe written, checked with the cookbook's own scripts, run live, and submitted as [temporalio/ai-cookbook#290](https://github.com/temporalio/ai-cookbook/pull/290); awaiting review |

## Definition of done (§15)

Met: clone, run a research workflow, kill the worker mid-run, restart, get the result without restarting the workflow. Completed work is distinguished from retried in-flight work in telemetry and the report (`attempt 2 … 1 earlier attempt interrupted`, `ledger_hit`), and evidence and failures are preserved and visible. Adoption signals depend on Exa's server-side join on the header (spec in attribution.md).
