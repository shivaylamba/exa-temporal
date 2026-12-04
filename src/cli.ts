/**
 * Research CLI.
 *
 *   npm run research -- "how do teams run durable AI agents in production?"
 *   npm run research -- "..." --max-queries 5 --max-cost 0.05 --id my-run
 *   npm run research -- agent "What changed in Temporal TypeScript SDK 1.27?" --effort minimal
 *   npm run research -- status <workflowId>
 *   npm run research -- cancel <workflowId>
 *   npm run research -- result <workflowId>
 *
 * Start `npm run server` and `npm run worker` first.
 */
import { parseArgs } from "node:util";
import { Client, Connection, WorkflowFailedError, type WorkflowHandle } from "@temporalio/client";
import { tracingRequested } from "./lib/otel-env";
import { TASK_QUEUE_DEFAULT, type AgentResearchProgress, type ResearchProgress, type ResearchResult } from "./shared/types";
import type { AgentResearchResult } from "./workflows/agent-research";

const USAGE = `usage:
  research "<question>" [--max-queries N] [--max-sources N] [--max-cost DOLLARS] [--max-seconds N] [--concurrency N] [--no-contents] [--id ID] [--no-wait]
  research agent "<question>" [--effort minimal|low|medium|high] [--max-cost DOLLARS (>= 1)] [--id ID] [--no-wait]
  research status|result|cancel <workflowId>`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "max-queries": { type: "string" },
      "max-sources": { type: "string" },
      "max-cost": { type: "string" },
      "max-seconds": { type: "string" },
      concurrency: { type: "string" },
      "no-contents": { type: "boolean" },
      effort: { type: "string" },
      id: { type: "string" },
      "no-wait": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || positionals.length === 0) {
    console.log(USAGE);
    return;
  }
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" });
  // With OTEL_EXPORTER_OTLP_ENDPOINT set, the StartWorkflow span here is the root of the run's trace.
  const tracing = tracingRequested() ? await (await import("./lib/otel")).setupTracing({ serviceName: "exa-temporal-cli" }) : undefined;
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? "default", plugins: tracing ? [tracing.plugin] : [] });
  const taskQueue = process.env.EXA_TEMPORAL_TASK_QUEUE ?? TASK_QUEUE_DEFAULT;
  const num = (v?: string) => (v === undefined ? undefined : Number(v));
  const [command, ...rest] = positionals;

  try {
    if (command === "status") {
      const handle = client.workflow.getHandle(rest[0]);
      const desc = await handle.describe();
      console.log(`${desc.workflowId}  ${desc.type}  ${desc.status.name}`);
      if (desc.status.name === "RUNNING") printProgress(await handle.query<ResearchProgress | AgentResearchProgress>("progress"));
      return;
    }
    if (command === "cancel") {
      await client.workflow.getHandle(rest[0]).cancel();
      console.log(`cancellation requested for ${rest[0]}`);
      return;
    }
    if (command === "result") {
      printResult(await client.workflow.getHandle(rest[0]).result(), values.json);
      return;
    }
    if (command === "agent") {
      const question = rest.join(" ");
      const handle = await client.workflow.start("agentResearchWorkflow", {
        taskQueue,
        workflowId: values.id ?? `agent-${slug(question)}-${Date.now().toString(36)}`,
        args: [{ question, effort: values.effort as never, maxCostDollars: num(values["max-cost"]) }],
      });
      await follow(handle, values["no-wait"], values.json);
      return;
    }
    const question = positionals.join(" ");
    const handle = await client.workflow.start("researchWorkflow", {
      taskQueue,
      workflowId: values.id ?? `research-${slug(question)}-${Date.now().toString(36)}`,
      args: [
        {
          question,
          limits: {
            maxQueries: num(values["max-queries"]),
            maxSources: num(values["max-sources"]),
            maxCostDollars: num(values["max-cost"]),
            maxDurationSeconds: num(values["max-seconds"]),
            maxConcurrent: num(values.concurrency),
            fetchContents: values["no-contents"] ? false : undefined,
          },
        },
      ],
    });
    await follow(handle, values["no-wait"], values.json);
  } finally {
    await tracing?.shutdown();
    await connection.close();
  }
}

async function follow(handle: WorkflowHandle, noWait?: boolean, json?: boolean) {
  console.error(`started ${handle.workflowId}`);
  console.error(`  Temporal UI: http://localhost:8233/namespaces/default/workflows/${encodeURIComponent(handle.workflowId)}`);
  if (noWait) return;
  let last = "";
  const timer = setInterval(async () => {
    try {
      const p = await handle.query<ResearchProgress | AgentResearchProgress>("progress");
      const line = progressLine(p);
      if (line !== last) console.error(`  ${line}`);
      last = line;
    } catch {
      /* no worker yet, or the workflow just closed */
    }
  }, 1000);
  try {
    printResult(await handle.result(), json);
  } catch (err) {
    if (err instanceof WorkflowFailedError) {
      console.error(`workflow ${handle.workflowId} ended: ${err.cause?.message ?? err.message}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  } finally {
    clearInterval(timer);
  }
}

function progressLine(p: ResearchProgress | AgentResearchProgress): string {
  if ("steps" in p) {
    const done = p.steps.filter((s) => s.status === "completed").length;
    const ledger = p.steps.filter((s) => s.fromLedger).length;
    return `[${p.stage}] ${done}/${p.steps.length} steps · ${p.sourcesFound} sources · $${p.cost.reportedDollars.toFixed(4)} reported${ledger ? ` · ${ledger} from ledger` : ""}`;
  }
  return `[${p.stage}] run ${p.runId ?? "…"} ${p.lastStatus ?? ""}${p.via ? ` (via ${p.via})` : ""}`;
}

function printProgress(p: ResearchProgress | AgentResearchProgress) {
  console.log(progressLine(p));
  if ("steps" in p) for (const s of p.steps) console.log(`  ${s.status.padEnd(14)} ${s.label}${s.requestId ? `  (${s.requestId})` : ""}`);
}

function printResult(result: ResearchResult | AgentResearchResult, json?: boolean) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if ("reportMarkdown" in result) {
    console.log(result.reportMarkdown);
    console.error(`report saved to ${result.reportPath}`);
  } else {
    console.log(result.text ?? JSON.stringify(result.structured, null, 2));
    console.log("");
    for (const c of result.citations) console.log(`- ${c.title ?? c.url}: ${c.url}`);
    console.error(`run ${result.runId} ${result.status} (${result.stopReason}) · $${result.costDollars ?? "?"} · run ID obtained via ${result.via}`);
  }
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
