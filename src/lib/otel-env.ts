/** Kept apart from otel.ts so checking it does not load the OpenTelemetry SDK. */
/** True when the environment asks for tracing. */
export function tracingRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.EXA_TEMPORAL_OTEL) && env.EXA_TEMPORAL_OTEL !== "off";
}
