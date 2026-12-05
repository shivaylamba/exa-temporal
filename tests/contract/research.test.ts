/**
 * Research workflow against the mock Exa API on a real (local) Temporal server.
 * No paid requests.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { WorkflowFailedError } from "@temporalio/client";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { startMockExa, type MockExa } from "../../src/testing/mock-exa";
import { FAST_TUNING, TEST_API_KEY, inProcessWorker, startTemporal, tempDataDir, testDeps, uniqueId, waitFor, workflowBundle } from "../helpers/harness";
import type { ResearchInput, ResearchProgress, ResearchResult } from "../../src/shared/types";

let env: TestWorkflowEnvironment;
let mock: MockExa;
let worker: Worker;
let running: Promise<void>;
let deps: ReturnType<typeof testDeps>;
const taskQueue = uniqueId("research-contract");

beforeAll(async () => {
  [env, mock] = await Promise.all([startTemporal(), startMockExa()]);
  deps = testDeps(mock, tempDataDir("contract"));
  worker = await inProcessWorker(env, taskQueue, deps);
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
  deps.telemetry.events.length = 0;
});

function start(input: Partial<ResearchInput> & { limits?: ResearchInput["limits"] } = {}, id = uniqueId("wf")) {
  return env.client.workflow.start("researchWorkflow", {
    taskQueue,
    workflowId: id,
    args: [{ question: "durable execution for AI agents", tuning: FAST_TUNING, ...input, limits: { maxQueries: 3, ...input.limits } }],
  });
}

const failureOf = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => undefined,
    (e) => e,
  );
  expect(err).toBeInstanceOf(WorkflowFailedError);
  return err as WorkflowFailedError;
};

describe("research workflow (mock Exa)", () => {
  it("searches, dedupes, fetches contents, stores evidence and writes a cited report", async () => {
    const handle = await start();
    const result: ResearchResult = await handle.result();

    expect(result.status).toBe("completed");
    const searches = mock.calls("POST /search").map((c) => c.body);
    expect(searches).toHaveLength(3);
    expect(mock.calls("POST /contents")).toHaveLength(1);
    // One question, three angles chosen with Exa parameters rather than words appended to the query.
    expect(new Set(searches.map((b) => b.query)).size).toBe(1);
    for (const b of searches) expect(b.objective).toMatch(/^Find sources that help answer this question/);
    expect(searches.filter((b) => b.startPublishedDate)).toHaveLength(1);
    expect(searches.filter((b) => b.category === "news")).toHaveLength(1);
    expect(result.queries[2]).toMatch(/ · news$/);
    // Three searches x five results, two URLs shared by every query -> 3*3 + 2 = 11 unique, capped at maxSources 8.
    expect(result.sources).toHaveLength(8);
    expect(result.sources[0].url).toBe("https://example.com/shared-0");
    expect(result.sources[0].queryIndexes).toEqual([0, 1, 2]);
    expect(result.cost.reportedDollars).toBeCloseTo(3 * 0.005 + 8 * 0.001, 6);
    expect(result.cost.unknownCostRequests).toBe(0);

    const report = readFileSync(result.reportPath, "utf8");
    expect(report).toContain("[1]");
    expect(report).toContain("https://example.com/shared-0");
    expect(report).toContain("mock-"); // request IDs preserved
    expect(deps.evidence.getSources(handle.workflowId)).toHaveLength(8);
    expect(deps.evidence.getDocuments(handle.workflowId)).toHaveLength(8);
  });

  it("sends the integration header on every request, and never puts the key in telemetry or failures", async () => {
    mock.setFault(({ path }) => (path === "/contents" ? { kind: "status", status: 400, body: { error: `bad request for key ${TEST_API_KEY}` } } : undefined));
    const handle = await start({ limits: { maxQueries: 2 } });
    const result: ResearchResult = await handle.result();

    expect(mock.requests.length).toBeGreaterThan(0);
    for (const r of mock.requests) {
      expect(r.headers["x-exa-integration"]).toBe("temporal-typescript");
      expect(r.headers["x-api-key"]).toBe(TEST_API_KEY);
    }
    const contentsStep = result.steps.find((s) => s.key === "contents")!;
    expect(contentsStep.status).toBe("failed");
    expect(contentsStep.error).toContain("[REDACTED]");
    expect(contentsStep.error).not.toContain(TEST_API_KEY);
    const history = JSON.stringify(await handle.fetchHistory());
    expect(history).not.toContain(TEST_API_KEY);
    expect(JSON.stringify(deps.telemetry.events)).not.toContain(TEST_API_KEY);
    expect(JSON.stringify(deps.telemetry.events)).not.toContain("durable execution"); // no query text by default
  });

  it("fails fast on 401: one request, no retries, typed failure", async () => {
    mock.setFault(() => ({ kind: "status", status: 401 }));
    const err = await failureOf((await start({ limits: { maxConcurrent: 1 } })).result());
    expect((err.cause as { type?: string })?.type).toBe("ExaAuthError");
    expect(mock.calls("POST /search")).toHaveLength(1);
  });

  it("retries 503s through Temporal and succeeds", async () => {
    mock.setFault(({ path, countForPath }) => (path === "/search" && countForPath <= 2 ? { kind: "status", status: 503 } : undefined));
    const result: ResearchResult = await (await start({ limits: { maxQueries: 1, fetchContents: false } })).result();
    expect(result.status).toBe("completed");
    expect(mock.calls("POST /search")).toHaveLength(3);
    // 5xx may come from a proxy in front of a request that ran: counted as unknown cost.
    expect(result.cost.unknownCostRequests).toBe(2);
  });

  it("waits for Retry-After on 429 before the next attempt", async () => {
    mock.setFault(({ path, countForPath }) => (path === "/search" && countForPath === 1 ? { kind: "status", status: 429, retryAfter: "2" } : undefined));
    await (await start({ limits: { maxQueries: 1, fetchContents: false } })).result();
    const [first, second] = mock.calls("POST /search");
    expect(second.arrivedAt - first.arrivedAt).toBeGreaterThanOrEqual(1900);
  });

  it("does not retry when Retry-After is past the deadline, and still writes a report", async () => {
    mock.setFault(({ path }) => (path === "/search" ? { kind: "status", status: 429, retryAfter: "120" } : undefined));
    const err = await failureOf((await start({ limits: { maxQueries: 1, fetchContents: false, maxDurationSeconds: 20 } })).result());
    expect(err.cause?.message).toContain("All 1 searches failed");
    expect(err.cause?.message).toContain("Retry-After 120s is past the activity deadline");
    expect(mock.calls("POST /search")).toHaveLength(1);
  });

  it("cancellation aborts the in-flight HTTP request and keeps the partial evidence", async () => {
    mock.setFault(({ path, countForPath }) => (path === "/search" && countForPath >= 2 ? { kind: "hang" } : undefined));
    const handle = await start({ limits: { maxQueries: 3, maxConcurrent: 1 } });
    await waitFor(() => mock.calls("POST /search").length === 2, 15_000, "second search to arrive");
    const cancelledAt = Date.now();
    await handle.cancel();
    const err = await handle.result().catch((e) => e);
    expect(err).toBeInstanceOf(WorkflowFailedError);

    const hung = mock.calls("POST /search")[1];
    await waitFor(() => hung.clientClosedAt !== undefined, 2000, "server to see the socket close");
    expect(hung.clientClosedAt! - cancelledAt).toBeLessThan(5000); // delivered via heartbeat
    expect(mock.calls("POST /search")).toHaveLength(2); // nothing new after cancellation
    expect(deps.evidence.getSources(handle.workflowId).length).toBeGreaterThan(0); // first search kept
  });

  it("cancellation during retry backoff stops further attempts", async () => {
    mock.setFault(({ path }) => (path === "/search" ? { kind: "status", status: 503 } : undefined));
    const handle = await start({ limits: { maxQueries: 1, fetchContents: false }, tuning: { ...FAST_TUNING, initialRetrySeconds: 5, maxAttempts: 5 } });
    await waitFor(() => mock.calls("POST /search").length === 1, 10_000, "first attempt");
    await new Promise((r) => setTimeout(r, 500)); // now in the 5 s backoff
    await handle.cancel();
    await handle.result().catch(() => {});
    await new Promise((r) => setTimeout(r, 6000)); // past when attempt 2 would have run
    expect(mock.calls("POST /search")).toHaveLength(1);
  });

  it("enforces the cost budget before starting calls", async () => {
    // $0.012 budget, $0.01 reserved per search: search 1 starts (and costs $0.005); searches 2 and 3 would pass the
    // budget with their reservation, so they are skipped. The $0.007 left buys page text for 3 URLs at $0.002 each.
    const result: ResearchResult = await (await start({ limits: { maxQueries: 3, maxConcurrent: 1, maxCostDollars: 0.012 } })).result();
    expect(result.status).toBe("budget_exhausted");
    expect(mock.calls("POST /search")).toHaveLength(1);
    expect(result.steps.filter((s) => s.status === "skipped_budget").map((s) => s.key)).toEqual(["search:1", "search:2"]);
    expect(mock.calls("POST /contents")[0].body.urls).toHaveLength(3);
    expect(result.cost.reportedDollars).toBeCloseTo(0.005 + 0.003, 6);
    expect(result.cost.reportedDollars).toBeLessThanOrEqual(0.012);
  });

  it("enforces the research deadline and reports what it gathered", async () => {
    mock.setFault(({ path, countForPath }) => (path === "/search" && countForPath >= 2 ? { kind: "hang" } : undefined));
    const result: ResearchResult = await (await start({ limits: { maxQueries: 3, maxConcurrent: 1, maxDurationSeconds: 4 } })).result();
    expect(result.status).toBe("deadline_exceeded");
    expect(result.sources.length).toBeGreaterThan(0);
    await waitFor(() => mock.calls("POST /search")[1].clientClosedAt !== undefined, 2000, "server to see the socket close");
    expect(result.reportMarkdown).toContain("research deadline");
  });

  it("rejects unbounded input before any request", async () => {
    const err = await failureOf((await start({ limits: { maxQueries: 500 } })).result());
    expect((err.cause as { type?: string })?.type).toBe("InvalidResearchInput");
    expect(mock.requests).toHaveLength(0);
  });

  it("exposes progress through a query while running", async () => {
    mock.setFault(({ path }) => (path === "/search" ? { kind: "ok", delayMs: 400 } : undefined));
    const handle = await start({ limits: { maxQueries: 3, maxConcurrent: 1, fetchContents: false } });
    await waitFor(() => mock.calls("POST /search").length >= 2, 10_000, "two searches");
    const p = await handle.query<ResearchProgress>("progress");
    expect(p.stage).toBe("searching");
    expect(p.steps.filter((s) => s.status === "completed").length).toBeGreaterThanOrEqual(1);
    await handle.result();
  });

  it("replays deterministically from recorded history", async () => {
    const handle = await start({ limits: { maxQueries: 2 } });
    await handle.result();
    const history = await handle.fetchHistory();
    await Worker.runReplayHistory({ workflowBundle: await workflowBundle() }, history, handle.workflowId);
  });
});
