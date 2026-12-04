/**
 * Failure-injection benchmark: the same research job, killed at the same
 * point, run three ways.
 *
 *   npm run bench                 mock Exa API (free, deterministic)
 *   npm run bench -- --live       real Exa API (about $0.30 per run: ~40 searches; needs EXA_API_KEY)
 *
 * Scenarios
 *   A. SIGKILL while search K+1 is in flight (K searches answered).
 *   B. SIGKILL right after search K is answered, before anything recorded it.
 *
 * Runners
 *   baseline         plain async loop (benchmarks/baseline.ts); restart = run again
 *   temporal         Temporal workflow, ledger reuse off (EXA_TEMPORAL_LEDGER_REUSE=0)
 *   temporal+ledger  Temporal workflow with the operation ledger (the default)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { startMockExa, type MockExa } from "../src/testing/mock-exa";
import { openDatabase } from "../src/lib/db";
import { OperationLedger } from "../src/lib/operation-ledger";
import { ROOT, exited, startTemporal, tempDataDir, uniqueId } from "../tests/helpers/harness";
import type { ResearchProgress, ResearchResult } from "../src/shared/types";

const LIVE = process.argv.includes("--live");
const N = LIVE ? 6 : 8;
const K = N / 2;
const QUERIES = LIVE
  ? ["durable execution for AI agents", "Temporal workflow retries best practices", "idempotency keys for paid APIs", "heartbeats and activity cancellation", "agent orchestration frameworks comparison", "web search API for LLM agents"]
  : Array.from({ length: N }, (_, i) => `benchmark query ${i}`);
const TUNING = { heartbeatSeconds: 2, initialRetrySeconds: 0.5, maxAttempts: 5, searchStartToCloseSeconds: 30, requestTimeoutMs: 20_000 };

interface Row {
  scenario: string;
  runner: string;
  requestsSent: number;
  answeredTwice: number;
  billedDollars: number;
  unknownCost: number;
  completed: boolean;
  recoverySeconds: number;
  totalSeconds: number;
}

let mock: MockExa | undefined;

function childEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, EXA_TEMPORAL_LOG: "silent", EXA_TEMPORAL_SUMMARY: "off", ...extra };
  if (mock) {
    env.EXA_BASE_URL = mock.url;
    env.EXA_API_KEY = "bench-key-0000000000000000";
  }
  for (const [k, v] of Object.entries(env)) if (v === undefined || v === "") delete env[k];
  return env;
}

function tsx(script: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", path.join(ROOT, script), ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
}

async function runBaseline(scenario: "A" | "B"): Promise<Row> {
  const t0 = Date.now();
  let sent = 0;
  const answered = new Map<number, number>();
  let billed = 0;
  let killedAt = 0;
  let finished = false;
  for (let run = 0; run < 2 && !finished; run++) {
    const fault = scenario === "B" && run === 0 ? `crash-after-answer:${K - 1}` : undefined;
    const child = tsx("benchmarks/baseline.ts", [JSON.stringify(QUERIES)], childEnv({ BASELINE_FAULT: fault }));
    child.stderr!.on("data", (d) => process.env.BENCH_DEBUG && process.stderr.write(d));
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      const e = JSON.parse(line);
      if (e.event === "send") {
        sent++;
        if (scenario === "A" && run === 0 && e.i === K) {
          killedAt = Date.now();
          child.kill("SIGKILL"); // search K is in flight, K answered
        }
      }
      if (e.event === "done") {
        answered.set(e.i, (answered.get(e.i) ?? 0) + 1);
        billed += e.cost ?? 0;
      }
      if (e.event === "finished") finished = true;
    });
    await exited(child);
    if (scenario === "B" && run === 0) killedAt = Date.now();
  }
  const done = Date.now();
  return {
    scenario,
    runner: "baseline",
    requestsSent: sent,
    answeredTwice: [...answered.values()].filter((n) => n > 1).length,
    billedDollars: billed,
    unknownCost: sent - [...answered.values()].reduce((a, b) => a + b, 0),
    completed: finished,
    recoverySeconds: (done - killedAt) / 1000,
    totalSeconds: (done - t0) / 1000,
  };
}

async function runTemporal(scenario: "A" | "B", ledger: boolean, address: string, client: Awaited<ReturnType<typeof startTemporal>>["client"]): Promise<Row> {
  const t0 = Date.now();
  const taskQueue = uniqueId("bench");
  const dataDir = tempDataDir("bench");
  const workerEnv = (fault?: string) =>
    childEnv({ TEMPORAL_ADDRESS: address, EXA_TEMPORAL_TASK_QUEUE: taskQueue, EXA_TEMPORAL_DATA_DIR: dataDir, EXA_TEMPORAL_FAULT: fault, EXA_TEMPORAL_LEDGER_REUSE: ledger ? undefined : "0" });
  const a = tsx("src/worker.ts", [], workerEnv(scenario === "B" ? `after-ledger-write:search:${K - 1}` : undefined));
  const handle = await client.workflow.start("researchWorkflow", {
    taskQueue,
    workflowId: uniqueId("bench-wf"),
    args: [{ question: "benchmark", queries: QUERIES, limits: { maxQueries: N, maxConcurrent: 1, fetchContents: false, maxCostDollars: 1 }, tuning: TUNING }],
  });
  let killedAt = 0;
  if (scenario === "A") {
    for (;;) {
      const p = await handle.query<ResearchProgress>("progress").catch(() => undefined);
      if (p && p.steps.filter((s) => s.status === "completed").length >= K) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    killedAt = Date.now();
    a.kill("SIGKILL");
  }
  await exited(a);
  if (scenario === "B") killedAt = Date.now();
  const b = tsx("src/worker.ts", [], workerEnv());
  const result: ResearchResult = await handle.result();
  const done = Date.now();
  b.kill("SIGTERM");
  await exited(b);
  const summary = new OperationLedger(openDatabase(dataDir)).summary(handle.workflowId);
  const db = openDatabase(dataDir);
  const twice = db
    .prepare(`SELECT COUNT(*) AS n FROM (SELECT op_key FROM attempts WHERE workflow_id = ? AND outcome = 'ok' GROUP BY op_key HAVING COUNT(*) > 1)`)
    .get(handle.workflowId) as { n: number };
  return {
    scenario,
    runner: ledger ? "temporal+ledger" : "temporal",
    requestsSent: summary.requestsSent,
    answeredTwice: twice.n,
    billedDollars: summary.reportedDollars,
    unknownCost: summary.unknownCostRequests,
    completed: result.sources.length > 0 && result.steps.every((s) => s.status === "completed"),
    recoverySeconds: (done - killedAt) / 1000,
    totalSeconds: (done - t0) / 1000,
  };
}

async function main() {
  if (!LIVE) mock = await startMockExa({ delayMs: 400 });
  const env = await startTemporal();
  const rows: Row[] = [];
  try {
    for (const scenario of ["A", "B"] as const) {
      rows.push(await runBaseline(scenario));
      rows.push(await runTemporal(scenario, false, env.address, env.client));
      rows.push(await runTemporal(scenario, true, env.address, env.client));
      console.error(`scenario ${scenario} done`);
    }
  } finally {
    await env.teardown();
    await mock?.close();
  }
  const md = render(rows);
  console.log(md);
  mkdirSync(path.join(ROOT, "benchmarks/results"), { recursive: true });
  const file = path.join(ROOT, `benchmarks/results/${LIVE ? "live" : "mock"}.md`);
  writeFileSync(file, md);
  console.error(`written to ${file}`);
}

function render(rows: Row[]): string {
  const head = `# Failure-injection benchmark (${LIVE ? "live Exa API" : "mock Exa API, 400 ms per search"})

${N} searches, one at a time. Generated ${new Date().toISOString()} by \`npm run bench${LIVE ? " -- --live" : ""}\`.

- **A**: worker/process SIGKILLed while search ${K + 1} is in flight (${K} answered).
- **B**: SIGKILLed right after search ${K} was answered, before anything recorded it.

"Answered twice" = searches Exa answered (and billed) more than once. "Unknown cost" = requests sent and never answered.
Recovery = from the kill to the finished result, including starting a new worker process.

| Scenario | Runner | Requests sent | Answered twice | Billed (reported) | Unknown cost | Finished | Recovery | Total |
|---|---|---|---|---|---|---|---|---|
`;
  return (
    head +
    rows
      .map((r) => `| ${r.scenario} | ${r.runner} | ${r.requestsSent} | ${r.answeredTwice} | $${r.billedDollars.toFixed(4)} | ${r.unknownCost} | ${r.completed ? "yes" : "no"} | ${r.recoverySeconds.toFixed(1)} s | ${r.totalSeconds.toFixed(1)} s |`)
      .join("\n") +
    "\n"
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
