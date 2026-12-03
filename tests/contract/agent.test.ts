/**
 * Agent run lifecycle against the mock Exa API: create once, poll, cancel on
 * the server, and never create a second run when a create's outcome is unknown.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WorkflowFailedError } from "@temporalio/client";
import type { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { startMockExa, type MockExa } from "../../src/testing/mock-exa";
import { FAST_TUNING, inProcessWorker, startTemporal, tempDataDir, testDeps, uniqueId, waitFor } from "../helpers/harness";
import type { AgentResearchInput } from "../../src/shared/types";
import type { AgentResearchResult } from "../../src/workflows/agent-research";

let env: TestWorkflowEnvironment;
let mock: MockExa;
let worker: Worker;
let running: Promise<void>;
let deps: ReturnType<typeof testDeps>;
const taskQueue = uniqueId("agent-contract");

beforeAll(async () => {
  [env, mock] = await Promise.all([startTemporal(), startMockExa({ agentPollsToComplete: 2 })]);
  deps = testDeps(mock, tempDataDir("agent"));
  worker = await inProcessWorker(env, taskQueue, deps);
  running = worker.run();
});
afterAll(async () => {
  worker?.shutdown();
  await running;
  await mock?.close();
  await env?.teardown();
});
beforeEach(() => mock.reset());
afterEach(() => {
  delete process.env.EXA_TEMPORAL_AGENT_IDEMPOTENCY;
});

const start = (input: Partial<AgentResearchInput> = {}) =>
  env.client.workflow.start("agentResearchWorkflow", {
    taskQueue,
    workflowId: uniqueId("agent"),
    args: [{ question: "What changed in Temporal TS SDK 1.27?", pollSeconds: 0.2, tuning: { ...FAST_TUNING, requestTimeoutMs: 1500 }, ...input }],
  });

const creates = () => mock.calls("POST /agent/runs").filter((r) => r.path === "/agent/runs");
const emptyList = { kind: "status" as const, status: 200, body: { object: "list", data: [], hasMore: false, nextCursor: null } };

describe("agent research workflow (mock Exa)", () => {
  it("creates one run, polls it to completion, and records its cost", async () => {
    const handle = await start({ maxCostDollars: 1 });
    const result: AgentResearchResult = await handle.result();
    expect(result.status).toBe("completed");
    expect(result.via).toBe("created");
    expect(result.citations[0].url).toBe("https://example.com/agent-source");
    expect(creates()).toHaveLength(1);
    const create = creates()[0];
    expect(create.headers["idempotency-key"]).toBe(result.idempotencyKey);
    expect(create.headers["x-exa-integration"]).toBe("temporal-typescript");
    expect(create.body.metadata.exaTemporalOpKey).toContain(handle.workflowId);
    expect(create.body.budget).toEqual({ maxCostDollars: 1 });
    expect(deps.ledger.summary(handle.workflowId).reportedDollars).toBeCloseTo(0.012, 6);
  });

  it("rejects a budget under Exa's $1 minimum before sending anything", async () => {
    const err = await (await start({ maxCostDollars: 0.05 })).result().catch((e) => e);
    expect(err).toBeInstanceOf(WorkflowFailedError);
    expect(mock.requests).toHaveLength(0);
  });

  it("create answered too late: the retry adopts the run it finds by metadata instead of creating another", async () => {
    mock.setFault(({ path, method, countForPath }) => (method === "POST" && path === "/agent/runs" && countForPath === 1 ? { kind: "succeed-then-hang" } : undefined));
    const result: AgentResearchResult = await (await start()).result();
    expect(result.via).toBe("reconciled-by-metadata");
    expect(creates()).toHaveLength(1);
    expect(mock.runs.size).toBe(1);
  });

  it("create answered too late and not listed yet: the resent create is deduplicated by Idempotency-Key", async () => {
    mock.setFault(({ path, method, countForPath }) => {
      if (method === "POST" && path === "/agent/runs" && countForPath === 1) return { kind: "succeed-then-hang" };
      if (method === "GET" && path === "/agent/runs") return emptyList;
      return undefined;
    });
    const result: AgentResearchResult = await (await start()).result();
    expect(result.via).toBe("idempotency-key");
    expect(creates()).toHaveLength(2);
    expect(creates()[0].headers["idempotency-key"]).toBe(creates()[1].headers["idempotency-key"]);
    expect(mock.runs.size).toBe(1);
  });

  it("without provider idempotency, an unreconcilable create fails as ambiguous instead of risking a duplicate", async () => {
    process.env.EXA_TEMPORAL_AGENT_IDEMPOTENCY = "ledger-only";
    mock.setFault(({ path, method, countForPath }) => {
      if (method === "POST" && path === "/agent/runs" && countForPath === 1) return { kind: "succeed-then-hang" };
      if (method === "GET" && path === "/agent/runs") return emptyList;
      return undefined;
    });
    const err = await (await start()).result().catch((e) => e);
    expect(err).toBeInstanceOf(WorkflowFailedError);
    expect((err.cause?.cause as { type?: string })?.type).toBe("ExaAmbiguousOperation");
    expect(creates()).toHaveLength(1);
    expect(creates()[0].headers["idempotency-key"]).toBeUndefined();
  });

  it("cancelling the workflow cancels the run on Exa's side", async () => {
    mock.config.agentPollsToComplete = Number.POSITIVE_INFINITY; // the run never finishes on its own
    const handle = await start({ pollSeconds: 0.5 });
    await waitFor(() => mock.calls("GET /agent/runs/").length >= 2, 10_000, "polling to start");
    await handle.cancel();
    await handle.result().catch(() => {});
    const cancels = mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/cancel"));
    expect(cancels).toHaveLength(1);
    expect([...mock.runs.values()][0].status).toBe("cancelled");
  });

  it("cancelling while the create is in flight still finds and cancels the run it started", async () => {
    mock.setFault(({ path, method }) => (method === "POST" && path === "/agent/runs" ? { kind: "succeed-then-hang" } : undefined));
    const handle = await start({ tuning: { ...FAST_TUNING, requestTimeoutMs: 20_000 } });
    await waitFor(() => creates().length === 1, 10_000, "create to arrive");
    await handle.cancel();
    await handle.result().catch(() => {});
    expect(creates()[0].clientClosedAt).toBeDefined();
    expect([...mock.runs.values()].map((r) => r.status)).toEqual(["cancelled"]);
  });
});
