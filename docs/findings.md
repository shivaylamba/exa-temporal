# What building this taught us about the Exa API

Verified against the live API on 2026-12-03 with exa-js 2.29.0, unless marked otherwise. These are the things a developer hits when they try to make Exa calls durable, and most are not in the SDK's types or README.

## 1. The Agent API honours `Idempotency-Key`, and matches on the key alone

- Two `POST /agent/runs` with the same `Idempotency-Key` returned the **same run ID**. That is the primitive a durable integration needs, and it closes the "worker died before recording the run ID" gap completely.
- The same key with a **different query** also returned the original run, silently: no 409, no 422. An integration that reuses keys across different requests gets a stale run without noticing. Here the key includes a hash of the request, and the activity checks the echoed metadata.
- Not documented in exa-js (`CreateAgentRunParams` has no idempotency field; the header goes through `requestOptions.headers`). Retention window of the key: unknown.
- **Suggestion for Exa:** document it, return 409/422 on a body mismatch (as Stripe does), and add an `idempotencyKey` request option in exa-js.

## 2. `/search` and `/contents` are not idempotent

The same `Idempotency-Key` on two searches gave two different request IDs. So a retried search after a crash is a second billed search. This is why the operation ledger exists; it narrows the double-billing window to the few milliseconds between Exa answering and the ledger write.

## 3. Agent `metadata` is echoed back, which makes reconciliation possible

`GET /agent/runs` returns each run's `request.metadata`. Tagging runs with an operation key lets a retry find the run an earlier attempt created even without idempotency keys. No server-side filter by metadata exists, so reconciliation pages through recent runs (3 pages × 50 here).

## 4. Agent budget limits the SDK types don't show

`budget: { maxCostDollars: 0.05, maxDurationSeconds: 60 }` is rejected with a 400:
- `maxCostDollars` must be **≥ 1**,
- `maxDurationSeconds` must be **≥ 300** and is **supported only for `ultra` effort**.

The SDK types accept any number. A per-run cost cap below $1 is therefore impossible server-side, so the research workflow enforces its own (client-side) budget, and the Agent workflow validates the $1 minimum before sending.

## 5. `ExaError` drops response headers, including `Retry-After`

exa-js maps an HTTP error to `ExaError { statusCode, requestId, tag, … }`. The response headers are gone, so a retry layer cannot honour `Retry-After` on a 429. Workaround here: a custom `fetch` (exa-js's `fetch` client option) that records headers per response. **Suggestion:** keep `retryAfter` (or the headers) on `ExaError`.

## 6. Cancelling a running Agent run still bills what it used

A minimal-effort run cancelled a few seconds in reported `costDollars.total: 0.012` (3 searches). Cancellation stops further spend; it does not refund. Cost reports here therefore record Agent cost at the terminal state, cancelled included.

## 7. Small things

- Minimal-effort Agent runs finished in about 4 s and cost $0.012; `/search` with highlights $0.007; `/contents` $0.001 per URL.
- Responses carry `x-request-id`, which matches the `requestId` in the body.
- `highlights` can be several thousand characters, so the report clips quotes.
- Observed once: a `minimal`-effort run asked an English question ("What is the latest stable version of the Temporal TypeScript SDK? One sentence.") answered in Spanish, with correct content and citations. Not reproduced; worth a `systemPrompt` like "Answer in the language of the question" if it matters.
- In a proxied environment Node's fetch needs `NODE_USE_ENV_PROXY=1`; without it exa-js fails with `fetch failed`.

## Corrections to the PRD's sketch

The PRD flagged its snippets as unexecuted. Running the design turned up:

| PRD sketch | What's needed |
|---|---|
| `nonRetryableErrorTypes: ["InvalidRequest", "AuthenticationError"]` | Those strings match nothing exa-js throws. Activities must throw `ApplicationFailure` with explicit `type`s (`ExaAuthError`, …) and the policy must list those. |
| Pass `context.cancellationSignal` to exa-js | Necessary, not sufficient: exa-js then throws its own `AbortError`, which Temporal treats as a failure (and may retry). Rethrow Temporal's `CancelledFailure`. Use `WAIT_CANCELLATION_COMPLETED` if you want history to prove the request stopped. |
| "Respect available retry guidance" | Needs the custom `fetch` above; exa-js doesn't expose `Retry-After`. Pass it as `nextRetryDelay`. |
| "Verify whether the API supports idempotency keys" | Agent runs: yes (but key-only matching). Search/contents: no. |
| Agent budget | `maxCostDollars ≥ 1`; `maxDurationSeconds` only for `ultra`. |
| Return `results` with highlights from the activity | Fine for highlights. Page text must not go through history: 2 MB payload cap, and history is replayed on every recovery. |
| "No re-execution of successfully recorded Activities" (KPI) | True for recorded ones. Unrecorded-but-answered ones re-execute; the ledger is what keeps them from costing twice. |
| Local dev server | `node:sqlite` for the ledger needs Node 22.5+. |
