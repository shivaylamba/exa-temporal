/**
 * Worker for the AI SDK example: the Exa activities from this repo plus the
 * model activities from AiSdkPlugin.
 *
 *   npm run ai-sdk:worker
 */
import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import { AiSdkPlugin } from "@temporalio/vercel-ai-sdk";
import type { ProviderV4 } from "@ai-sdk/provider";
import { createActivities, createDefaultDeps, type ActivityDeps } from "../../src/activities";
import { modelFromEnv, researchProvider } from "./model-provider";

export const AI_SDK_TASK_QUEUE = "exa-ai-sdk";
export const AI_SDK_WORKFLOWS_PATH = fileURLToPath(new URL("./workflows.ts", import.meta.url));

export async function createAiSdkWorker(opts: { connection: NativeConnection; modelProvider: ProviderV4; taskQueue?: string; deps?: ActivityDeps; namespace?: string }) {
  return Worker.create({
    connection: opts.connection,
    namespace: opts.namespace ?? "default",
    taskQueue: opts.taskQueue ?? AI_SDK_TASK_QUEUE,
    workflowsPath: AI_SDK_WORKFLOWS_PATH,
    activities: createActivities(opts.deps ?? createDefaultDeps()),
    plugins: [new AiSdkPlugin({ modelProvider: opts.modelProvider })],
    maxHeartbeatThrottleInterval: "2s",
    stickyQueueScheduleToStartTimeout: "5s",
  });
}

async function main() {
  const address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233";
  const connection = await NativeConnection.connect({ address });
  const { model, description } = modelFromEnv();
  const worker = await createAiSdkWorker({ connection, modelProvider: researchProvider(model) });
  console.error(`[ai-sdk worker] model ${description}; polling "${worker.options.taskQueue}" on ${address}`);
  await worker.run();
  await connection.close();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
