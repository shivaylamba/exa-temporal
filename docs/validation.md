# Quickstart validation

The PRD's adoption milestone asks for outside developers to reach a first successful search quickly. That needs people who did not build this. What is recorded here is the closest stand-in: a fresh clone, following only the README, on 2026-12-04.

## Clean-room run

| Step (README order) | Result | Time from clone |
|---|---|---|
| `git clone`, `npm install` | 258 packages | 9 s |
| `cp .env.example .env`, add `EXA_API_KEY` | | |
| `npm run server` | dev server up, `.data/` created | |
| `npm run worker` | polling `exa-research` | |
| `npm run research -- "how do teams make AI research agents reliable?"` | completed, 8 sources from 3 queries, $0.029, report written | **31 s** |
| `npm run demo:crash -- --mock` | worker A killed mid-search, worker B finished; 2 searches reused, 1 retried, 1 unknown-cost request reported | |
| `EXA_TEMPORAL_OTEL=console npm run worker` + a research run | `StartActivity`/`RunActivity`/`RunWorkflow` spans and an `exa.search` span with request ID, cost and status; no query text in any span | |

The PRD's target is a first search in under 5 minutes. The 31 s here is a lower bound, not a measurement of a new user:

- the Temporal CLI was already installed (a new user installs it: `brew install temporal`, or a download);
- npm's cache was warm;
- the person running it wrote the README.

## Friction found and fixed

| Found | Fix |
|---|---|
| Exa highlights can start with markdown headings (`## 27.2.1. …`), which rendered as headings inside the report's bullet list | `oneLine()` strips heading markers; unit test |
| (earlier) `npm run server` failed on a fresh clone because `.data/` did not exist | the script creates it |
| (earlier) behind an HTTP proxy, Node's `fetch` ignores `HTTPS_PROXY` and exa-js fails with `fetch failed` | `NODE_USE_ENV_PROXY=1`, in Troubleshooting |

## What real external validation still needs

The kit for it is ready: [`docs/tester-brief.md`](tester-brief.md) (what to send testers) and a **Quickstart feedback** issue form (`.github/ISSUE_TEMPLATE/quickstart-feedback.yml`) that records time to first search, setup and where each person got stuck.

- Three to five developers who have not seen the code, each timed from clone to first report, with notes on where they stopped. A good mix: one who knows Temporal and not Exa, one the other way round, one who knows neither.
- One run on macOS and one on Windows (WSL); everything here ran on Linux.
- The cookbook recipe reviewed by Temporal's DevRel team (`@temporalio/devrel` owns the repository), which is the real test of whether it fits there.
