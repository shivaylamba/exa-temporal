/**
 * Kills real worker processes (SIGKILL: no shutdown hooks, no cleanup) in the
 * middle of a workflow, starts a new one, and checks what was repeated.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { startMockExa, type MockExa } from "../../src/testing/mock-exa";
import { openDatabase } from "../../src/lib/db";
import { OperationLedger } from "../../src/lib/operation-ledger";
import { FAST_TUNING, exited, spawnWorker, startTemporal, tempDataDir, uniqueId, waitFor } from "../helpers/harness";
import type { ResearchResult } from "../../src/shared/types";
import type { AgentResearchResult } from "../../src/workflows/agent-research";

let env: TestWorkflowEnvironment;
let mock: MockExa;
const children: ChildProcess[] = [];

beforeAll(async () => {
  [env, mock] = await Promise.all([startTemporal(), startMockExa()]);
});
afterAll(async () => {
  for (const c of children) c.kill("SIGKILL");
  await mock?.close();
  await env?.teardown();
});
beforeEach(() => mock.reset());

function worker(taskQueue: string, dataDir: string, label: string, fault?: string) {
  const c = spawnWorker({ address: env.address, taskQueue, mockUrl: mock.url, dataDir, label, fault });
  children.push(c);
  return c;
}

const searchesFor = (query: string) => mock.calls("POST /search").filter((r) => r.body?.query === query);

describe("worker crash recovery", () => {
  it("resumes after SIGKILL mid-run: finished searches are not repeated, only the in-flight one is", async () => {
    const taskQueue = uniqueId("crash");
    const dataDir = tempDataDir("crash");
    mock.config.delayMs = 700;
    const a = worker(taskQueue, dataDir, "worker-A");
    const handle = await env.client.workflow.start("researchWorkflow", {
      taskQueue,
      workflowId: uniqueId("crash-wf"),
      args: [{ question: "durable agents", queries: ["q0", "q1", "q2", "q3", "q4"], limits: { maxQueries: 5, maxConcurrent: 1 }, tuning: FAST_TUNING }],
    });
    await waitFor(() => mock.calls("POST /search").length === 3, 60_000, "third search to be in flight");
    a.kill("SIGKILL");
    await exited(a);
    const killedAt = Date.now();

    worker(taskQueue, dataDir, "worker-B");
    const result: ResearchResult = await handle.result();
    const recoveredInMs = Date.now() - killedAt;

    expect(result.status).toBe("completed");
    expect(["q0", "q1", "q2", "q3", "q4"].map((q) => searchesFor(q).length)).toEqual([1, 1, 2, 1, 1]);
    expect(searchesFor("q2")[0].clientClosedAt).toBeDefined(); // the killed worker's socket closed
    expect(result.steps.filter((s) => s.fromLedger)).toHaveLength(0); // replayed from history, not even a ledger lookup
    expect(result.cost.unknownCostRequests).toBe(1); // the interrupted q2 request: Exa may have billed it
    expect(recoveredInMs).toBeLessThan(30_000);
  });

  it("crash after Exa answered but before Temporal recorded it: the ledger stops the second paid request", async () => {
    const taskQueue = uniqueId("ledger");
    const dataDir = tempDataDir("ledger");
    const a = worker(taskQueue, dataDir, "worker-A", "after-ledger-write:search:1");
    const handle = await env.client.workflow.start("researchWorkflow", {
      taskQueue,
      workflowId: uniqueId("ledger-wf"),
      args: [{ question: "durable agents", queries: ["q0", "q1", "q2"], limits: { maxQueries: 3, maxConcurrent: 1, fetchContents: false }, tuning: FAST_TUNING }],
    });
    await exited(a); // the fault kills it right after the ledger write for search:1
    worker(taskQueue, dataDir, "worker-B");
    const result: ResearchResult = await handle.result();

    expect(searchesFor("q1")).toHaveLength(1); // Temporal ran the activity again; the ledger answered it
    expect(result.steps.find((s) => s.key === "search:1")?.fromLedger).toBe(true);
    const summary = new OperationLedger(openDatabase(dataDir)).summary(handle.workflowId);
    expect(summary.ledgerHits).toBe(1);
    expect(summary.requestsSent).toBe(3);
    expect(result.cost.reportedDollars).toBeCloseTo(3 * 0.005, 6); // q1 counted once
  });

  it("agent run: a new worker resumes polling the same run; no second run is created", async () => {
    const taskQueue = uniqueId("agent-crash");
    const dataDir = tempDataDir("agent-crash");
    mock.config.agentPollsToComplete = Number.POSITIVE_INFINITY;
    const a = worker(taskQueue, dataDir, "worker-A");
    const handle = await env.client.workflow.start("agentResearchWorkflow", {
      taskQueue,
      workflowId: uniqueId("agent-crash-wf"),
      args: [{ question: "long research question", pollSeconds: 0.3, tuning: FAST_TUNING }],
    });
    await waitFor(() => mock.calls("GET /agent/runs/").length >= 3, 60_000, "polling");
    a.kill("SIGKILL");
    await exited(a);
    mock.config.agentPollsToComplete = 0; // finishes on the next poll
    worker(taskQueue, dataDir, "worker-B");
    const result: AgentResearchResult = await handle.result();

    expect(result.status).toBe("completed");
    expect(mock.requests.filter((r) => r.method === "POST" && r.path === "/agent/runs")).toHaveLength(1);
    expect(mock.runs.size).toBe(1);
  });
});
