/**
 * Shared test harness: a local Temporal dev server, the mock Exa API, and
 * workers wired to both.
 *
 * The Temporal server comes from TestWorkflowEnvironment.createLocal(). It
 * downloads the Temporal CLI unless TEMPORAL_CLI_PATH (or `temporal` on PATH,
 * or ~/.local/bin/temporal) points at an existing binary.
 */
import { existsSync, mkdtempSync } from "node:fs";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { bundleWorkflowCode, DefaultLogger, Runtime, Worker, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import { createActivities } from "../../src/activities";
import { openDatabase } from "../../src/lib/db";
import { OperationLedger } from "../../src/lib/operation-ledger";
import { EvidenceStore } from "../../src/lib/evidence-store";
import { Telemetry } from "../../src/lib/telemetry";
import { createExaClient } from "../../src/lib/exa-client";
import { WORKFLOWS_PATH } from "../../src/worker";
import type { ActivityDeps } from "../../src/activities/runtime";
import type { MockExa } from "../../src/testing/mock-exa";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** Looks like a real key so redaction is exercised. */
export const TEST_API_KEY = "test-key-8f3c2a91-0b7d-4e55-a1c6-3d9e7f2b4c10";

export function temporalCliPath(): string | undefined {
  if (process.env.TEMPORAL_CLI_PATH) return process.env.TEMPORAL_CLI_PATH;
  try {
    return execFileSync("which", ["temporal"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    const local = path.join(os.homedir(), ".local/bin/temporal");
    return existsSync(local) ? local : undefined;
  }
}

let runtimeInstalled = false;
export async function startTemporal(): Promise<TestWorkflowEnvironment> {
  if (!runtimeInstalled) {
    Runtime.install({ logger: new DefaultLogger(process.env.DEBUG_WORKER ? "INFO" : "ERROR") });
    runtimeInstalled = true;
  }
  const cli = temporalCliPath();
  return TestWorkflowEnvironment.createLocal({
    server: {
      ...(cli ? { executable: { type: "existing-path" as const, path: cli } } : {}),
      extraArgs: ["--log-level", "error"],
      // The 5 s default is not always enough for a cold start (first test file, busy CI runner).
      startupTimeout: "30s",
    },
  });
}

let bundle: Promise<WorkflowBundleWithSourceMap> | undefined;
export function workflowBundle() {
  bundle ??= bundleWorkflowCode({ workflowsPath: WORKFLOWS_PATH, logger: { info() {}, warn() {}, error: console.error, debug() {}, trace() {}, log() {} } as never });
  return bundle;
}

export function tempDataDir(label: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `exa-temporal-${label}-`));
}

export function testDeps(mock: MockExa, dataDir: string): ActivityDeps & { telemetry: Telemetry } {
  const db = openDatabase(dataDir);
  return {
    ledger: new OperationLedger(db),
    evidence: new EvidenceStore(db, dataDir),
    telemetry: new Telemetry({ dataDir, level: "silent", keepInMemory: true }),
    exaFactory: (onResponse) => createExaClient({ apiKey: TEST_API_KEY, baseUrl: mock.url, onResponse }),
    // Never call the real Claude API from tests, even when ANTHROPIC_API_KEY is set. summary.test.ts overrides this.
    claude: { config: { enabled: false, model: "claude-opus-5-5", effort: "medium", reason: "disabled in tests" } },
  };
}

export async function inProcessWorker(env: TestWorkflowEnvironment, taskQueue: string, deps: ActivityDeps): Promise<Worker> {
  return Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowBundle: await workflowBundle(),
    activities: createActivities(deps),
    maxConcurrentActivityTaskExecutions: 8,
    maxHeartbeatThrottleInterval: "2s",
  });
}

/** Runs `fn` while the worker runs, then shuts it down. */
export async function withWorker<T>(worker: Worker, fn: () => Promise<T>): Promise<T> {
  return worker.runUntil(fn);
}

let seq = 0;
export function uniqueId(prefix: string): string {
  return `${prefix}-${process.pid}-${Date.now().toString(36)}-${++seq}`;
}

/** Starts `src/worker.ts` in a child process, so a test can SIGKILL it. */
export function spawnWorker(opts: { address: string; taskQueue: string; mockUrl: string; dataDir: string; fault?: string; label: string; env?: Record<string, string> }): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "src/worker.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      TEMPORAL_ADDRESS: opts.address,
      EXA_TEMPORAL_TASK_QUEUE: opts.taskQueue,
      EXA_API_KEY: TEST_API_KEY,
      EXA_BASE_URL: opts.mockUrl,
      EXA_TEMPORAL_DATA_DIR: opts.dataDir,
      EXA_TEMPORAL_LOG: process.env.DEBUG_WORKER ? "info" : "silent",
      EXA_TEMPORAL_FAULT: opts.fault ?? "",
      EXA_TEMPORAL_SUMMARY: "off",
      ...opts.env,
    },
    stdio: ["ignore", "inherit", process.env.DEBUG_WORKER ? "inherit" : "pipe"],
  });
  child.stderr?.on("data", (d) => {
    const s = String(d);
    if (/error|fault/i.test(s) && !/ExperimentalWarning/.test(s)) process.stderr.write(`[${opts.label}] ${s}`);
  });
  return child;
}

export async function waitFor(cond: () => boolean, timeoutMs = 30_000, what = "condition"): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", () => resolve())));
}

/** Fast timeouts so failure paths finish in seconds. */
export const FAST_TUNING = { heartbeatSeconds: 2, initialRetrySeconds: 0.2, maxAttempts: 3, searchStartToCloseSeconds: 15, requestTimeoutMs: 5000 };
