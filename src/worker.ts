/**
 * Temporal worker that runs the research workflows and the Exa activities.
 *
 *   npm run worker
 */
import { fileURLToPath } from "node:url";
import { NativeConnection, Worker, type WorkerOptions } from "@temporalio/worker";
import { createActivities, createDefaultDeps, type ActivityDeps } from "./activities";
import { tracingRequested } from "./lib/otel-env";
import { TASK_QUEUE_DEFAULT } from "./shared/types";

export const WORKFLOWS_PATH = fileURLToPath(new URL("./workflows/index.ts", import.meta.url));

export interface ExaWorkerOptions {
  connection: NativeConnection;
  namespace?: string;
  taskQueue?: string;
  deps?: ActivityDeps;
  /** Exa activities running at once on this worker. Default 4 (EXA_TEMPORAL_MAX_CONCURRENT). */
  maxConcurrentActivities?: number;
  workerOptions?: Partial<WorkerOptions>;
}

export async function createExaWorker(opts: ExaWorkerOptions): Promise<Worker> {
  return Worker.create({
    connection: opts.connection,
    namespace: opts.namespace ?? process.env.TEMPORAL_NAMESPACE ?? "default",
    taskQueue: opts.taskQueue ?? process.env.EXA_TEMPORAL_TASK_QUEUE ?? TASK_QUEUE_DEFAULT,
    workflowsPath: WORKFLOWS_PATH,
    activities: createActivities(opts.deps ?? createDefaultDeps()),
    maxConcurrentActivityTaskExecutions: opts.maxConcurrentActivities ?? Number(process.env.EXA_TEMPORAL_MAX_CONCURRENT ?? 4),
    // A crashed worker's sticky workflow tasks move to another worker after this long.
    stickyQueueScheduleToStartTimeout: "5s",
    // Cancellation reaches an activity in the reply to a heartbeat the worker sends to the server. Temporal
    // throttles those to 80% of the heartbeat timeout (8 s for 10 s); cap it so a cancel lands within ~2 s.
    maxHeartbeatThrottleInterval: "2s",
    ...opts.workerOptions,
  });
}

async function main() {
  const address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233";
  const connection = await NativeConnection.connect({ address });
  // Tracing is off unless OTEL_EXPORTER_OTLP_ENDPOINT (or EXA_TEMPORAL_OTEL=console) is set; see src/lib/otel.ts.
  const tracing = tracingRequested() ? await (await import("./lib/otel")).setupTracing({ serviceName: "exa-temporal-worker" }) : undefined;
  const worker = await createExaWorker({ connection, workerOptions: tracing ? { plugins: [tracing.plugin] } : undefined });
  console.error(`[worker] pid ${process.pid} polling task queue "${worker.options.taskQueue}" on ${address}`);
  await worker.run(); // returns after SIGINT/SIGTERM, once in-flight tasks finish or the grace time passes
  await tracing?.shutdown();
  await connection.close();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
