# Exa research agent on the Vercel AI SDK, durable with Temporal

A tool-calling agent written with the [Vercel AI SDK](https://ai-sdk.dev) (`generateText` + an `exaSearch` tool) running as a Temporal workflow through [`@temporalio/vercel-ai-sdk`](https://www.npmjs.com/package/@temporalio/vercel-ai-sdk).

- Each **model call** is the `invokeModel` activity that `AiSdkPlugin` registers.
- Each **Exa search** the model asks for is this repo's `searchActivity`: operation ledger, cancellation that reaches the socket, typed retries, `x-exa-integration` header.

So if the worker dies after the model has asked for three searches and two have finished, a new worker replays the model call and the two searches from history and runs only the third.

```bash
npm run server                      # terminal 1
```

```bash
ANTHROPIC_API_KEY=... npm run ai-sdk:worker      # terminal 2; Claude Opus 5.5 via @ai-sdk/anthropic
```

```bash
npm run ai-sdk -- "How do Temporal activity heartbeats detect a crashed worker?"   # terminal 3
```

Any OpenAI-compatible endpoint works too:

```bash
AI_SDK_BASE_URL=https://api.tokenfactory.nebius.com/v1 AI_SDK_API_KEY=... AI_SDK_MODEL=Qwen/Qwen3-30B-A3B-Instruct-2507 npm run ai-sdk:worker
```

A live run with that model is in [`docs/transcripts/ai-sdk-live.txt`](../../docs/transcripts/ai-sdk-live.txt): 2 model calls, 3 Exa searches, $0.021 of Exa.

| File | |
|---|---|
| `workflows.ts` | `aiSdkResearchWorkflow`: `generateText` with the `exaSearch` tool, a search cap, numbered sources |
| `model-provider.ts` | maps the `research` alias to a model from the environment, so the workflow names no provider |
| `worker.ts` | Exa activities + `AiSdkPlugin` on task queue `exa-ai-sdk` |
| `run.ts` | starts a run and prints the answer and sources |

Tests: `tests/contract/ai-sdk.test.ts` scripts the AI SDK's `MockLanguageModelV4` to call the tool twice, checks the event history (`invokeModel, searchActivity, invokeModel, searchActivity, invokeModel`), and replays it without calling the model or Exa.

Notes from building it:

- Tool `execute` functions run in the workflow sandbox, so they must not do I/O themselves; call an activity from them, as `exaSearch` does.
- Keep the model ID out of the workflow (here, an alias): a model change is then a worker deploy, not a workflow version.
- The AI SDK `timeout` option does not work in the workflow sandbox; the model activity's `startToCloseTimeout` (set on `TemporalProvider`) is the timeout.
