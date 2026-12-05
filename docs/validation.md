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
| The extra searches added "official documentation" and "recent developments" to the question, which read badly in every report and asked Exa for something other than the question | the planner keeps the question and varies Exa parameters (`objective`, `startPublishedDate`, `category`); all five searches checked against the live API on 2026-12-05, each returning a different set of sources, $0.007 each |
| Exa highlights can start with markdown headings (`## 27.2.1. …`), which rendered as headings inside the report's bullet list | `oneLine()` strips heading markers; unit test |
| (earlier) `npm run server` failed on a fresh clone because `.data/` did not exist | the script creates it |
| (earlier) behind an HTTP proxy, Node's `fetch` ignores `HTTPS_PROXY` and exa-js fails with `fetch failed` | `NODE_USE_ENV_PROXY=1`, in Troubleshooting |

## Live Claude summary

Run on 2026-12-05 on macOS, by the repository owner, with a real Anthropic API key: one research run about a public person's career, a question the sources could not answer.

| Check | Result |
|---|---|
| Summary written | yes, by `claude-opus-5-5`, request ID recorded |
| Citations | every `[n]` pointed at one of the 8 sources; none removed as invalid |
| Unanswerable question | the summary said the sources did not answer it and listed only what they did show, rather than guessing |
| Uncited paragraphs flagged | 3: the opening answer, a lead-in sentence and the closing caveat, which make no claim from a source |
| Cost | Exa $0.029 (4 requests); Claude 15,348 input and 908 output tokens, about $0.080 at list price |

Two findings:

- **The summary costs more than the searches,** about 2.7×. `EXA_TEMPORAL_SUMMARY_EFFORT=low` or a smaller model would be the first things to try for cheap runs.
- **The uncited-paragraph check flags framing sentences as well as unsupported claims.** That is the safe direction for a warning, but a reader can't tell the two apart from the count.

Setup friction from the same run: the Temporal CLI was not installed, and the worker had been started before the key was added to `.env`, so the first run failed with `EXA_API_KEY is not set`. The error message and Troubleshooting now say to restart the worker.

## What real external validation still needs

The kit for it is ready: [`docs/tester-brief.md`](tester-brief.md) (what to send testers) and a **Quickstart feedback** issue form (`.github/ISSUE_TEMPLATE/quickstart-feedback.yml`) that records time to first search, setup and where each person got stuck.

- Three to five developers who have not seen the code, each timed from clone to first report, with notes on where they stopped. A good mix: one who knows Temporal and not Exa, one the other way round, one who knows neither.
- One run on Windows (WSL). The clean-room run above was on Linux; the live Claude run was on macOS.
- The cookbook recipe reviewed by Temporal's DevRel team (`@temporalio/devrel` owns the repository), which is the real test of whether it fits there.
