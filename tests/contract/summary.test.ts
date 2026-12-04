/**
 * The optional Claude summary, against the mock Exa API and a mock Claude
 * Messages API (server-sent events, so the official SDK's streaming path
 * runs unchanged). No paid requests.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { MockActivityEnvironment, type TestWorkflowEnvironment } from "@temporalio/testing";
import type { Worker } from "@temporalio/worker";
import { startMockExa, type MockExa } from "../../src/testing/mock-exa";
import { startMockClaude, type MockClaude } from "../../src/testing/mock-anthropic";
import { createActivities } from "../../src/activities";
import type { SummaryConfig } from "../../src/lib/claude-summary";
import { FAST_TUNING, TEST_API_KEY, inProcessWorker, startTemporal, tempDataDir, testDeps, uniqueId } from "../helpers/harness";
import type { ResearchInput, ResearchResult, SourceRef } from "../../src/shared/types";

const CLAUDE_KEY = "sk-ant-test-0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c";

let env: TestWorkflowEnvironment;
let mock: MockExa;
let claude: MockClaude;
let worker: Worker;
let running: Promise<void>;
let deps: ReturnType<typeof testDeps>;
const config: SummaryConfig = { enabled: true, model: "claude-opus-5-5", effort: "medium" };
const taskQueue = uniqueId("summary-contract");

beforeAll(async () => {
  [env, mock, claude] = await Promise.all([startTemporal(), startMockExa(), startMockClaude()]);
  deps = testDeps(mock, tempDataDir("summary"));
  deps.claude = { config, factory: () => new Anthropic({ apiKey: CLAUDE_KEY, baseURL: claude.url, maxRetries: 0, timeout: 10_000 }) };
  worker = await inProcessWorker(env, taskQueue, deps);
  running = worker.run();
});

afterAll(async () => {
  worker?.shutdown();
  await running;
  await Promise.all([mock?.close(), claude?.close()]);
  await env?.teardown();
});

beforeEach(() => {
  mock.reset();
  claude.reset();
  config.enabled = true;
});

async function research(input: Partial<ResearchInput> = {}): Promise<ResearchResult> {
  const handle = await env.client.workflow.start("researchWorkflow", {
    taskQueue,
    workflowId: uniqueId("wf"),
    args: [{ question: "durable execution for AI agents", tuning: FAST_TUNING, limits: { maxQueries: 2 }, ...input }],
  });
  return handle.result();
}

describe("Claude summary", () => {
  it("writes a cited summary with the official SDK, and removes citations to sources that do not exist", async () => {
    const result = await research();
    expect(result.status).toBe("completed");
    expect(result.summary?.status).toBe("written");
    expect(result.summary?.cited).toEqual([1, 2, 3]);
    expect(result.summary?.removedCitations).toEqual([42]);
    expect(result.summary?.markdown).not.toContain("[42]");

    const report = readFileSync(result.reportPath, "utf8");
    expect(report.indexOf("## Summary")).toBeLessThan(report.indexOf("## Key evidence"));
    expect(report).toContain("1 citation(s) to nonexistent sources removed");
    expect(report).toMatch(/Summary: 2400 input and 180 output tokens, about \$0\.0132/);

    // The request: streaming, adaptive thinking, explicit effort, server-side fallbacks, evidence as numbered sources.
    expect(claude.requests).toHaveLength(1);
    const req = claude.requests[0];
    expect(req.path).toContain("/v1/messages");
    expect(req.headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
    expect(req.headers.authorization ?? req.headers["x-api-key"]).toContain(CLAUDE_KEY);
    expect(req.body).toMatchObject({ model: "claude-opus-5-5", stream: true, thinking: { type: "adaptive" }, output_config: { effort: "medium" }, fallbacks: "default" });
    expect(req.body.system).toContain("untrusted web content");
    const userTurn = req.body.messages[0].content as string;
    expect(userTurn).toContain('<source n="1">');
    expect(userTurn).toContain(`<source n="${result.sources.length}">`);
    expect(userTurn).toContain("https://example.com/shared-0");

    // Claude's usage is reported separately: the Exa cost report is unchanged.
    expect(result.cost.reportedDollars).toBeCloseTo(2 * 0.005 + result.sources.length * 0.001, 6);
    expect(JSON.stringify(deps.telemetry.events)).not.toContain(CLAUDE_KEY);
  });

  it("names the model that answered after a server-side fallback", async () => {
    claude.setBehavior(() => ({ kind: "text", text: "Answer [1].", model: "claude-opus-4-8", fallbackFrom: "claude-opus-5-5" }));
    const result = await research();
    expect(result.summary?.servedBy).toBe("claude-opus-4-8");
    expect(result.reportMarkdown).toContain("claude-opus-5-5, answered by claude-opus-4-8 after a server-side fallback");
  });

  it("a refusal is not retried, and the extractive report still ships", async () => {
    claude.setBehavior(() => ({ kind: "refusal", category: "cyber" }));
    const result = await research();
    expect(result.status).toBe("completed");
    expect(result.summary).toBeUndefined();
    expect(claude.requests).toHaveLength(1);
    expect(result.notes.join(" ")).toContain("No Claude summary: ClaudeRefusal");
    expect(result.reportMarkdown).not.toContain("## Summary");
    expect(result.reportMarkdown).toContain("## Key evidence");
  });

  it("401 fails fast without retries", async () => {
    claude.setBehavior(() => ({ kind: "status", status: 401 }));
    const result = await research();
    expect(claude.requests).toHaveLength(1);
    expect(result.notes.join(" ")).toContain("ClaudeAuthError");
    expect(result.notes.join(" ")).not.toContain(CLAUDE_KEY);
  });

  it("429 waits for Retry-After, then succeeds", async () => {
    claude.setBehavior((n) => (n === 1 ? { kind: "status", status: 429, retryAfter: "1" } : { kind: "text", text: "Answer [1]." }));
    const result = await research();
    expect(result.summary?.status).toBe("written");
    expect(claude.requests).toHaveLength(2);
    expect(claude.requests[1].arrivedAt - claude.requests[0].arrivedAt).toBeGreaterThanOrEqual(900);
  });

  it("529 overloaded is retried by Temporal (the SDK's own retries are off)", async () => {
    claude.setBehavior((n) => (n === 1 ? { kind: "status", status: 529 } : { kind: "text", text: "Answer [2]." }));
    const result = await research();
    expect(result.summary?.cited).toEqual([2]);
    expect(claude.requests).toHaveLength(2);
  });

  it("discards a summary that cites nothing", async () => {
    claude.setBehavior(() => ({ kind: "text", text: "Durable execution is great and everyone should use it." }));
    const result = await research();
    expect(result.summary).toBeUndefined();
    expect(result.notes.join(" ")).toContain("ClaudeUncitedSummary");
    expect(claude.requests).toHaveLength(1);
  });

  it("is skipped without credentials, and per run with summary: false", async () => {
    config.enabled = false;
    config.reason = "no Anthropic credentials on the worker";
    const off = await research();
    expect(off.summary?.status).toBe("skipped");
    expect(off.reportMarkdown).toContain("extractive only (no Anthropic credentials on the worker)");
    config.enabled = true;
    const optedOut = await research({ summary: false });
    expect(optedOut.summary).toBeUndefined();
    expect(claude.requests).toHaveLength(0);
  });

  it("reuses a stored summary from the ledger instead of paying for it again", async () => {
    const activities = createActivities(deps);
    const sources: SourceRef[] = [{ url: "https://example.com/a", title: "A", highlights: ["alpha"], queryIndexes: [0] } as SourceRef];
    const info = { workflowExecution: { workflowId: uniqueId("ledger"), runId: "r1" } } as never;
    const first = await new MockActivityEnvironment(info).run(activities.summarizeEvidence, { question: "q", sources });
    const second = await new MockActivityEnvironment(info).run(activities.summarizeEvidence, { question: "q", sources });
    expect(first.fromLedger).toBeUndefined();
    expect(second.fromLedger).toBe(true);
    expect(second.markdown).toBe(first.markdown);
    expect(claude.requests).toHaveLength(1);
    expect(TEST_API_KEY).not.toBe(CLAUDE_KEY);
  });
});
