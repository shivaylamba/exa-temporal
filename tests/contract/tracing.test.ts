/**
 * OpenTelemetry: one trace per research run, from the client's StartWorkflow
 * span through the workflow and activities down to each Exa request.
 * Spans go to an in-memory exporter. No paid requests.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@temporalio/client";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { startMockExa, type MockExa } from "../../src/testing/mock-exa";
import { createActivities } from "../../src/activities";
import { WORKFLOWS_PATH } from "../../src/worker";
import { setupTracing, type Tracing } from "../../src/lib/otel";
import { FAST_TUNING, TEST_API_KEY, startTemporal, tempDataDir, testDeps, uniqueId } from "../helpers/harness";
import type { ResearchResult } from "../../src/shared/types";

let env: TestWorkflowEnvironment;
let mock: MockExa;
let tracing: Tracing;
const exporter = new InMemorySpanExporter();

beforeAll(async () => {
  [env, mock] = await Promise.all([startTemporal(), startMockExa()]);
  tracing = await setupTracing({ serviceName: "exa-temporal-test", processor: new SimpleSpanProcessor(exporter) });
});

afterAll(async () => {
  await tracing?.shutdown();
  await mock?.close();
  await env?.teardown();
});

describe("OpenTelemetry tracing", () => {
  it("puts the client, workflow, activities and every Exa request in one trace, without query text", async () => {
    const taskQueue = uniqueId("tracing");
    const deps = testDeps(mock, tempDataDir("tracing"));
    // workflowsPath, not a prebuilt bundle: the plugin adds its workflow interceptor module to the bundle.
    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath: WORKFLOWS_PATH,
      activities: createActivities(deps),
      plugins: [tracing.plugin],
    });
    const client = new Client({ connection: env.connection, plugins: [tracing.plugin] });
    const question = "durable execution for AI agents";

    const result: ResearchResult = await worker.runUntil(
      client.workflow.execute("researchWorkflow", {
        taskQueue,
        workflowId: uniqueId("wf"),
        args: [{ question, tuning: FAST_TUNING, limits: { maxQueries: 2 } }],
      }),
    );
    expect(result.status).toBe("completed");
    await tracing.provider.forceFlush();

    const spans = exporter.getFinishedSpans();
    const byName = (prefix: string) => spans.filter((s) => s.name.startsWith(prefix));
    const start = byName("StartWorkflow:researchWorkflow")[0];
    expect(start).toBeDefined();
    const traceId = start.spanContext().traceId;

    expect(byName("RunWorkflow:researchWorkflow").length).toBeGreaterThan(0);
    const exaSpans = byName("exa.");
    expect(exaSpans.map((s) => s.name).sort()).toEqual(["exa.contents", "exa.search", "exa.search"]);
    for (const s of [...byName("RunWorkflow"), ...byName("RunActivity"), ...exaSpans]) expect(s.spanContext().traceId).toBe(traceId);

    // Each Exa span is a child of its activity span, and carries what the telemetry records.
    const activitySpanIds = new Set(byName("RunActivity").map((s) => s.spanContext().spanId));
    for (const s of exaSpans) expect(activitySpanIds.has(parentId(s)!)).toBe(true);
    const search = exaSpans.find((s) => s.name === "exa.search")!;
    expect(search.attributes).toMatchObject({ "exa.operation": "search", outcome: "ok", "http.response.status_code": 200, "exa.cost_status": "reported" });
    expect(String(search.attributes["exa.request_id"])).toMatch(/^mock-/);
    expect(search.resource.attributes["exa.integration"]).toBe("temporal-typescript");

    const all = JSON.stringify(spans.map((s) => ({ n: s.name, a: s.attributes })));
    expect(all).not.toContain(question);
    expect(all).not.toContain(TEST_API_KEY);
  });
});

function parentId(s: ReadableSpan): string | undefined {
  const anySpan = s as unknown as { parentSpanId?: string; parentSpanContext?: { spanId: string } };
  return anySpan.parentSpanContext?.spanId ?? anySpan.parentSpanId;
}
