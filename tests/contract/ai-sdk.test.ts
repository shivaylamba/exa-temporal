/**
 * The Vercel AI SDK example: a tool-calling agent whose model calls and Exa
 * searches are activities. Uses the AI SDK's mock model and the mock Exa API.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { AiSdkPlugin } from "@temporalio/vercel-ai-sdk";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4CallOptions, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { startMockExa, type MockExa } from "../../src/testing/mock-exa";
import { createAiSdkWorker, AI_SDK_WORKFLOWS_PATH } from "../../examples/ai-sdk/worker";
import { researchProvider } from "../../examples/ai-sdk/model-provider";
import type { AiSdkResearchResult } from "../../examples/ai-sdk/workflows";
import { startTemporal, tempDataDir, testDeps, uniqueId } from "../helpers/harness";

const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 20, reasoning: 0 } };
const toolCall = (query: string, id: string): LanguageModelV4GenerateResult => ({
  content: [{ type: "tool-call", toolCallId: id, toolName: "exaSearch", input: JSON.stringify({ query }) }],
  finishReason: { unified: "tool-calls", raw: "tool_use" },
  usage,
  warnings: [],
});
const answer = (text: string): LanguageModelV4GenerateResult => ({ content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "end_turn" }, usage, warnings: [] });

let env: TestWorkflowEnvironment;
let mock: MockExa;
let worker: Worker;
let running: Promise<void>;
let script: Array<(o: LanguageModelV4CallOptions) => LanguageModelV4GenerateResult>;
const calls: LanguageModelV4CallOptions[] = [];
const model = new MockLanguageModelV4({
  doGenerate: async (options) => {
    calls.push(options);
    const next = script.shift();
    if (!next) throw new Error("mock model called more times than scripted");
    return next(options);
  },
});
const plugin = new AiSdkPlugin({ modelProvider: researchProvider(model) });
const taskQueue = uniqueId("ai-sdk");

beforeAll(async () => {
  [env, mock] = await Promise.all([startTemporal(), startMockExa()]);
  worker = await createAiSdkWorker({ connection: env.nativeConnection, modelProvider: researchProvider(model), taskQueue, deps: testDeps(mock, tempDataDir("ai-sdk")) });
  running = worker.run();
});

afterAll(async () => {
  worker?.shutdown();
  await running;
  await mock?.close();
  await env?.teardown();
});

beforeEach(() => {
  mock.reset();
  calls.length = 0;
});

describe("Vercel AI SDK example", () => {
  it("runs model calls and Exa tool calls as activities, and replays without calling either again", async () => {
    script = [() => toolCall("durable execution AI agents", "t1"), () => toolCall("temporal activity retries", "t2"), () => answer("Durable execution keeps agent progress [1][2].")];
    const handle = await env.client.workflow.start("aiSdkResearchWorkflow", { taskQueue, workflowId: uniqueId("wf"), args: [{ question: "How do durable agents survive crashes?" }] });
    const r: AiSdkResearchResult = await handle.result();

    expect(r.answer).toBe("Durable execution keeps agent progress [1][2].");
    expect(r.modelCalls).toBe(3);
    expect(r.searches.map((s) => s.query)).toEqual(["durable execution AI agents", "temporal activity retries"]);
    expect(r.searches.every((s) => s.requestId?.startsWith("mock-"))).toBe(true);
    expect(mock.calls("POST /search")).toHaveLength(2);
    expect(mock.requests.every((q) => q.headers["x-exa-integration"] === "temporal-typescript")).toBe(true);
    // Sources are numbered once across searches: shared URLs keep their first number.
    expect(new Set(r.sources.map((s) => s.url)).size).toBe(r.sources.length);
    expect(r.sources.map((s) => s.n)).toEqual(r.sources.map((_, i) => i + 1));

    // The second model call saw the tool result, with numbered sources.
    const toolResult = JSON.stringify(calls[1].prompt);
    expect(toolResult).toContain('"n":1');
    expect(toolResult).toContain("https://example.com/");

    const history = await handle.fetchHistory();
    const scheduled = history.events!.filter((e) => e.activityTaskScheduledEventAttributes).map((e) => e.activityTaskScheduledEventAttributes!.activityType!.name);
    expect(scheduled).toEqual(["invokeModel", "searchActivity", "invokeModel", "searchActivity", "invokeModel"]);

    script = []; // replay must not call the model
    await Worker.runReplayHistory({ workflowsPath: AI_SDK_WORKFLOWS_PATH, plugins: [plugin] }, history, handle.workflowId);
    expect(calls).toHaveLength(3);
  });

  it("caps the number of searches the model can make", async () => {
    script = [
      () => toolCall("q1", "a"),
      () => toolCall("q2", "b"),
      () => toolCall("q3", "c"),
      () => answer("Done [1]."),
    ];
    const r: AiSdkResearchResult = await env.client.workflow.execute("aiSdkResearchWorkflow", {
      taskQueue,
      workflowId: uniqueId("wf"),
      args: [{ question: "anything", maxSearches: 2 }],
    });
    expect(r.searches).toHaveLength(2);
    expect(mock.calls("POST /search")).toHaveLength(2);
    expect(JSON.stringify(calls[3].prompt)).toContain("Search limit of 2 reached");
  });
});
