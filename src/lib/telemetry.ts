/**
 * Structured telemetry for Exa calls made from activities.
 *
 * One JSON object per line, on stderr and in `<dataDir>/telemetry.jsonl`.
 * Attribute names follow OpenTelemetry conventions where one exists
 * (`http.response.status_code`, `error.type`) so the same records can become
 * span attributes later.
 *
 * By default nothing here contains the API key, query text or page content.
 * Set EXA_TEMPORAL_LOG_QUERIES=1 to include query text in local logs.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redactDeep } from "./redact";
import { INTEGRATION_ID, INTEGRATION_VERSION } from "./exa-client";

export interface ExaCallEvent {
  event: "exa.call";
  "temporal.workflow_id": string;
  "temporal.activity_id": string;
  "temporal.activity_type": string;
  "temporal.attempt": number;
  "exa.integration": string;
  "exa.integration_version": string;
  "exa.operation": string;
  "exa.step_key": string;
  outcome: "ok" | "error" | "cancelled" | "ledger_hit" | "reconciled";
  "http.response.status_code"?: number;
  "exa.request_id"?: string;
  "exa.cost_dollars"?: number;
  "exa.cost_status": "reported" | "unknown" | "none";
  "error.type"?: string;
  "error.retryable"?: boolean;
  duration_ms: number;
  "exa.query"?: string;
  [extra: string]: unknown;
}

export type TelemetryEvent = ExaCallEvent | ({ event: string } & Record<string, unknown>);

export interface TelemetrySink {
  emit(event: TelemetryEvent): void;
}

export class Telemetry {
  readonly events: TelemetryEvent[] = [];
  private readonly file?: string;
  private readonly level: string;
  readonly logQueries: boolean;

  constructor(opts: { dataDir?: string; level?: string; logQueries?: boolean; keepInMemory?: boolean } = {}) {
    this.level = opts.level ?? process.env.EXA_TEMPORAL_LOG ?? "info";
    this.logQueries = opts.logQueries ?? process.env.EXA_TEMPORAL_LOG_QUERIES === "1";
    if (opts.dataDir) {
      mkdirSync(opts.dataDir, { recursive: true });
      this.file = path.join(opts.dataDir, "telemetry.jsonl");
    }
    this.keepInMemory = opts.keepInMemory ?? false;
  }

  private readonly keepInMemory: boolean;

  emit(event: TelemetryEvent): void {
    const record = redactDeep({ ts: new Date().toISOString(), pid: process.pid, ...event });
    if (this.keepInMemory) this.events.push(record);
    const line = JSON.stringify(record);
    if (this.file) appendFileSync(this.file, line + "\n");
    if (this.level !== "silent") process.stderr.write(line + "\n");
  }

  base(): Pick<ExaCallEvent, "exa.integration" | "exa.integration_version"> {
    return { "exa.integration": INTEGRATION_ID, "exa.integration_version": INTEGRATION_VERSION };
  }
}
