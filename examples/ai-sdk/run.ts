/**
 *   npm run ai-sdk -- "What changed in the Temporal TypeScript SDK this year?"
 */
import { Client, Connection } from "@temporalio/client";
import { AI_SDK_TASK_QUEUE } from "./worker";
import type { AiSdkResearchResult } from "./workflows";

async function main() {
  const question = process.argv.slice(2).join(" ").trim();
  if (!question) {
    console.error('usage: npm run ai-sdk -- "<question>"');
    process.exit(2);
  }
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" });
  try {
    const client = new Client({ connection });
    const workflowId = `ai-sdk-${Date.now().toString(36)}`;
    const handle = await client.workflow.start("aiSdkResearchWorkflow", { taskQueue: AI_SDK_TASK_QUEUE, workflowId, args: [{ question }] });
    console.error(`started ${workflowId}\n  Temporal UI: http://localhost:8233/namespaces/default/workflows/${workflowId}`);
    const r: AiSdkResearchResult = await handle.result();
    console.log(`\n${r.answer}\n`);
    for (const s of r.sources) console.log(`[${s.n}] ${s.title ?? ""} ${s.url}`);
    const exaCost = r.searches.reduce((sum, s) => sum + (s.costDollars ?? 0), 0);
    console.error(`\n${r.modelCalls} model calls, ${r.searches.length} Exa searches ($${exaCost.toFixed(4)}), finish: ${r.finishReason}`);
  } finally {
    await connection.close();
  }
}

main().catch((err) => {
  console.error(err?.cause?.message ?? err?.message ?? err);
  process.exit(1);
});
