/**
 * OpenTelemetry tracing, off unless configured.
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run worker
 *   EXA_TEMPORAL_OTEL=console npm run worker        # print spans to stderr
 *
 * What gets traced, in one trace per research run:
 *   - Temporal's spans from @temporalio/interceptors-opentelemetry: StartWorkflow
 *     (CLI), RunWorkflow, StartActivity, RunActivity. Workflow spans leave the
 *     deterministic sandbox through a sink, so replay does not emit them twice.
 *   - One `exa.<operation>` CLIENT span per Exa request, under its RunActivity
 *     span, with the request ID, cost, status, outcome and error type. Query
 *     text and page content are never put on spans.
 *   - The Claude summary call: the Anthropic SDK creates its own spans under
 *     the active span once a tracer provider is registered (metadata only by
 *     default, no prompt text).
 */
import { Resource } from "@opentelemetry/resources";
import { BatchSpanProcessor, ConsoleSpanExporter, SimpleSpanProcessor, type SpanExporter, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { OpenTelemetryPlugin } from "@temporalio/interceptors-opentelemetry";
import { INTEGRATION_ID, INTEGRATION_VERSION } from "./exa-client";
export { tracingRequested } from "./otel-env";

export interface Tracing {
  /** Pass to `Worker.create({ plugins })` and `new Client({ plugins })`. */
  plugin: OpenTelemetryPlugin;
  provider: NodeTracerProvider;
  /** Flushes and stops exporting. Call before the process exits. */
  shutdown(): Promise<void>;
}

/**
 * Registers a global tracer provider and returns the Temporal plugin that
 * uses it. With no `processor`, exports over OTLP/HTTP (standard OTEL_*
 * variables) or to the console when EXA_TEMPORAL_OTEL=console.
 */
export async function setupTracing(opts: { serviceName: string; processor?: SpanProcessor } = { serviceName: "exa-temporal-worker" }): Promise<Tracing> {
  const resource = new Resource({
    "service.name": process.env.OTEL_SERVICE_NAME ?? opts.serviceName,
    "service.version": INTEGRATION_VERSION,
    "exa.integration": INTEGRATION_ID,
  });
  const processor = opts.processor ?? (await defaultProcessor());
  const provider = new NodeTracerProvider({ resource, spanProcessors: [processor] });
  provider.register(); // also installs the async context manager, so SDK spans nest under activity spans
  const plugin = new OpenTelemetryPlugin({ resource, spanProcessor: processor });
  return { plugin, provider, shutdown: () => provider.shutdown() };
}

async function defaultProcessor(): Promise<SpanProcessor> {
  if (process.env.EXA_TEMPORAL_OTEL === "console") return new SimpleSpanProcessor(new ConsoleSpanExporter());
  const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
  const exporter: SpanExporter = new OTLPTraceExporter();
  return new BatchSpanProcessor(exporter);
}
