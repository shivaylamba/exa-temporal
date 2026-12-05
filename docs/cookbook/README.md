# Temporal AI Cookbook submission

Submitted as [temporalio/ai-cookbook#290](https://github.com/temporalio/ai-cookbook/pull/290) on 2026-12-05, awaiting review.

A new recipe for [temporalio/ai-cookbook](https://github.com/temporalio/ai-cookbook): `agents/exa_research_ai_sdk_typescript`, a durable research agent with Exa search and the AI SDK by Vercel. It is a short, self-contained recipe in the cookbook's format. It is not a copy of this repository: it shows the core pattern and points to this repo for the ledger, budgets, Agent runs and tracing.

The recipe is in [`0001-Add-durable-research-agent-recipe-with-Exa-search-an.patch`](0001-Add-durable-research-agent-recipe-with-Exa-search-an.patch), a `git format-patch` against the cookbook's `main` as of 2026-12-04.

## Checked against the cookbook's own rules

| Cookbook requirement (CONTRIBUTING.md, CLAUDE.md) | Status |
|---|---|
| Recipe layout matching the existing TypeScript recipe (`agents/ai_sdk_by_vercel_typescript`) | same files: `src/{activities,workflows,worker,client}.ts`, `package.json`, `tsconfig.json`, lockfile |
| README front matter (`description`, `tags`, `priority`) | `node .github/scripts/validate-frontmatter.js` passes (18 READMEs) |
| Tags reuse existing ones | `[agents, typescript, claude]` |
| Code in the README uses `SNIPSTART` markers | `node .github/scripts/sync-readme-snippets.js --check` passes (100 snippets) |
| Retries belong to Temporal | `maxRetries: 0` on `generateText`; exa-js does not retry |
| All permanent errors non-retryable | Exa 400, 401, 402, 403, 404, 422 → non-retryable `ApplicationFailure` |
| Prose style (sentence-case headings, Temporal terms capitalized, no filler) | followed |
| Builds | `npm install && npm run build` passes |
| Runs | live run on 2026-12-04 with real Exa, the model name served by an OpenAI-compatible endpoint (no Anthropic key was available): 5 sources, cited answer |

Not done: the cookbook's CI runs Python tests only and the existing TypeScript recipe has none, so this one has none either. A test with the AI SDK's `MockLanguageModelV4` (as in this repo's `tests/contract/ai-sdk.test.ts`) would be a good addition if maintainers want one.

## How to submit

From a fork of `temporalio/ai-cookbook`:

```bash
git checkout -b exa-research-ai-sdk-typescript
```

```bash
git am /path/to/exa-temporal/docs/cookbook/0001-Add-durable-research-agent-recipe-with-Exa-search-an.patch
```

```bash
cd agents/exa_research_ai_sdk_typescript && npm install && npm run build
```

The pull request above was opened this way. To reproduce it, run it once with real keys (`EXA_API_KEY`, `ANTHROPIC_API_KEY`; see the recipe README), push, and open the PR. The "Going further" section links to this repository, https://github.com/shivaylamba/exa-temporal.

## PR description

> **Add a durable research agent recipe with Exa search and the AI SDK by Vercel (TypeScript)**
>
> Adds `agents/exa_research_ai_sdk_typescript`: a `generateText` agent with an `exaSearch` tool backed by a Temporal Activity. It follows the structure of `agents/ai_sdk_by_vercel_typescript` and adds the patterns a paid search API needs:
>
> - permanent Exa errors (400, 401, 402, 403, 404, 422) are non-retryable; rate limits, 5xx and network errors go to Temporal's retry policy;
> - the Activity passes its cancellation signal to `exa-js`, so cancelling the Workflow aborts the HTTP request;
> - the Activity returns clipped highlights, not pages, to keep Event History small;
> - `maxRetries: 0` on `generateText`, so Temporal is the only retry layer;
> - sources are numbered once across searches so the model's `[n]` citations stay consistent.
>
> Checks: front matter and snippet scripts pass; `npm run build` passes; run end to end against the live Exa API.
