/**
 * The demo from the PRD: kill the worker halfway through a research run,
 * start a new one, get the finished result, and show what was and was not
 * repeated.
 *
 *   npm run demo:crash                  real Exa API (about $0.04), needs EXA_API_KEY
 *   npm run demo:crash -- --mock        mock Exa API
 *   npm run demo:crash -- --after-answer   kill right after Exa answers, before Temporal records it (ledger case)
 *
 * Uses TEMPORAL_ADDRESS if set (e.g. `npm run server` + the Temporal UI at :8233), otherwise starts a throwaway server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client, Connection } from "@temporalio/client";
import { startMockExa, type MockExa } from "../src/testing/mock-exa";
import { ROOT, exited, startTemporal, tempDataDir, uniqueId } from "../tests/helpers/harness";
import type { ResearchProgress, ResearchResult } from "../src/shared/types";

const MOCK = process.argv.includes("--mock");
const AFTER_ANSWER = process.argv.includes("--after-answer");
const QUERIES = [
  "durable execution for long-running AI agents",
  "Temporal activity heartbeats and cancellation",
  "idempotency keys for paid API calls",
  "web search APIs built for LLM agents",
];
const KILL_AFTER = 2;

const t0 = Date.now();
const clock = () => `+${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
const say = (s: string) => console.log(`${clock()}  ${s}`);

async function main() {
  let mock: MockExa | undefined;
  if (MOCK) mock = await startMockExa({ delayMs: 600 });
  const ephemeral = process.env.TEMPORAL_ADDRESS ? undefined : await startTemporal();
  const address = process.env.TEMPORAL_ADDRESS ?? ephemeral!.address;
  const connection = await Connection.connect({ address });
  const client = new Client({ connection });
  const taskQueue = uniqueId("demo");
  const dataDir = tempDataDir("demo");

  const startWorker = (name: string, fault?: string): ChildProcess => {
    const env: NodeJS.ProcessEnv = { ...process.env, TEMPORAL_ADDRESS: address, EXA_TEMPORAL_TASK_QUEUE: taskQueue, EXA_TEMPORAL_DATA_DIR: dataDir, EXA_TEMPORAL_LOG: "silent", EXA_TEMPORAL_SUMMARY: "off" };
    if (fault) env.EXA_TEMPORAL_FAULT = fault;
    if (mock) Object.assign(env, { EXA_BASE_URL: mock.url, EXA_API_KEY: "demo-key-00000000000000" });
    const child = spawn(process.execPath, ["--import", "tsx", "--env-file-if-exists=.env", path.join(ROOT, "src/worker.ts")], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr!.on("data", (d) => /\[fault\]/.test(String(d)) && say(`${name}: ${String(d).trim()}`));
    say(`${name} started (pid ${child.pid})`);
    return child;
  };

  const a = startWorker("worker A", AFTER_ANSWER ? `after-ledger-write:search:${KILL_AFTER - 1}` : undefined);
  const handle = await client.workflow.start("researchWorkflow", {
    taskQueue,
    workflowId: uniqueId("demo-research"),
    args: [{ question: "How do teams make AI research agents reliable?", queries: QUERIES, limits: { maxQueries: 4, maxConcurrent: 1, maxSources: 6 }, tuning: { heartbeatSeconds: 3 } }],
  });
  say(`workflow ${handle.workflowId} started: ${QUERIES.length} searches, then page text, then report`);

  let seen = 0;
  for (;;) {
    if (AFTER_ANSWER && (a.exitCode !== null || a.signalCode !== null)) break;
    // A query needs a live worker; don't wait 30 s for one that was just killed.
    const p = await Promise.race([handle.query<ResearchProgress>("progress"), new Promise<undefined>((r) => setTimeout(r, 1000))]).catch(() => undefined);
    const done = p?.steps.filter((s) => s.status === "completed") ?? [];
    for (const s of done.slice(seen)) say(`  ✓ ${s.label} (${s.requestId}, $${s.costDollars ?? "?"})`);
    seen = done.length;
    if (AFTER_ANSWER ? a.exitCode !== null || a.signalCode !== null : seen >= KILL_AFTER) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!AFTER_ANSWER) {
    a.kill("SIGKILL");
    say(`✗ worker A killed with SIGKILL while search ${KILL_AFTER + 1} is in flight`);
  }
  await exited(a);
  await new Promise((r) => setTimeout(r, 1500));
  const b = startWorker("worker B");

  const result: ResearchResult = await handle.result();
  say(`workflow finished: ${result.status}, ${result.sources.length} sources`);
  b.kill("SIGTERM");
  await exited(b);

  console.log("\nWhat each Exa call did (from telemetry.jsonl, both workers):\n");
  const events = readFileSync(path.join(dataDir, "telemetry.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.event === "exa.call");
  const pids = [...new Set(events.map((e) => e.pid))];
  for (const e of events) {
    const who = pids.indexOf(e.pid) === 0 ? "A" : "B";
    console.log(
      `  worker ${who}  ${e["exa.step_key"].padEnd(9)} attempt ${e["temporal.attempt"]}  ${e.outcome.padEnd(10)} ${String(e["exa.request_id"] ?? "").padEnd(34)} ${e["exa.cost_dollars"] !== undefined ? `$${e["exa.cost_dollars"]}` : ""}${e.interrupted_attempts ? `  (${e.interrupted_attempts} earlier attempt interrupted)` : ""}`,
    );
  }
  console.log(`\nCost reported by Exa: $${result.cost.reportedDollars.toFixed(4)} · requests with unknown cost (sent, never answered): ${result.cost.unknownCostRequests}`);
  console.log(`Report: ${result.reportPath}`);

  await connection.close();
  await ephemeral?.teardown();
  await mock?.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
