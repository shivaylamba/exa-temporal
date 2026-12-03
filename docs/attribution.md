# Attribution and KPI specification

## What the integration sends

Every Exa request from an activity carries:

```
x-exa-integration: temporal-typescript
User-Agent: exa-node <exa-js version>        (set by exa-js)
```

`x-exa-integration` follows the convention exa-mcp-server already uses (one value per integration surface, e.g. `deep-search-mcp`). The value is a proposal pending Exa's approval; override it with `EXA_TEMPORAL_INTEGRATION_ID`. The contract tests assert the header on every request.

Agent runs also carry `metadata.temporalWorkflowId` and `metadata.exaTemporalOpKey`. They exist for reconciliation; they contain no user data.

Not sent: the integration version (no header for it yet; it is in local telemetry as `exa.integration_version`), query text, user identifiers.

## What Exa can measure from that header (server side)

Definitions use Exa's existing notion of a *project* (an API key's team). "Integration request" = a request whose `x-exa-integration` is `temporal-typescript`.

| KPI | Definition | Notes |
|---|---|---|
| Adoption | Distinct projects with ≥ 1 successful integration request in the period | Successful = HTTP 2xx |
| Activation rate | Of projects whose first-ever integration request falls in week W, the share that reach ≥ 1 successful request within 24 h | Separates "tried it, hit 401" from "got it working" |
| Time to first successful call | Per project: first 2xx minus first integration request | Target: under 5 min in the documented setup (the quickstart is 6 commands) |
| D7 / D30 retention | Of projects activated in week W, the share with an integration request in days 7–13 / 30–36 | |
| Depth | Integration requests per active project per week; share that include `/agent/runs` | |
| Error mix | Integration requests by status class; 401 share among new projects | A high 401 share at activation = onboarding problem |
| Retry overhead | Requests per completed research run (needs the request-ID join below, or client telemetry) | |

## What the integration measures locally

`<dataDir>/telemetry.jsonl` (one record per activity attempt) and the ledger give, per workflow:

| Metric | Source |
|---|---|
| Workflow success rate | Temporal visibility: completed / started, by `WorkflowType` |
| Requests per workflow, ledger hits, interrupted attempts | `ledger.summary(workflowId)` |
| Known cost per successful workflow | `cost.reportedDollars` on the result |
| Cost at risk | `cost.unknownCostRequests`: sent, never answered |
| Attempt distribution and error categories | `temporal.attempt`, `error.type` in telemetry |
| Recovery count | attempts with `outcome = interrupted` |

None of it leaves the machine. If a team wants to report it, the records are shaped as OpenTelemetry attributes; export them to their own collector, not to Exa.

## Joining the two

Every telemetry record has `exa.request_id`, which is the `x-request-id` Exa logs. A developer filing a bug can hand over request IDs from the report's "How this was produced" table, and Exa can find those exact requests without anyone sharing queries or keys.
