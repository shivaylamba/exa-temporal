/**
 * Operation ledger: a record, outside Temporal, of every cost-sensitive Exa
 * call an activity makes.
 *
 * Temporal records an activity's result only when the activity returns. If a
 * worker dies after Exa answered but before that, Temporal runs the activity
 * again and the request is sent (and billed) again. The ledger closes most of
 * that window: the activity writes the answer here as soon as it has it, and
 * a retry of the same step returns the stored answer instead of calling Exa.
 *
 * It also keeps one row per attempt, so cost reports can separate what Exa
 * reported from requests whose outcome nobody saw.
 *
 * What it cannot do: if the worker dies between Exa sending the answer and
 * the ledger write (a few milliseconds), that request is still paid twice.
 * Only a provider-side idempotency key closes that gap; the Agent API honours
 * one, `/search` and `/contents` do not.
 */
import type { Database } from "./db";

export type OperationStatus = "pending" | "succeeded" | "failed" | "ambiguous";

export interface OperationRow {
  op_key: string;
  workflow_id: string;
  step_key: string;
  kind: string;
  request_hash: string;
  status: OperationStatus;
  result_json: string | null;
  external_id: string | null;
  request_id: string | null;
  cost_dollars: number | null;
}

export type AttemptOutcome = "ok" | "error" | "cancelled" | "interrupted" | "ledger_hit" | "usage";
export type CostStatus = "reported" | "unknown" | "none";

export interface BeginAttempt {
  opKey: string;
  workflowId: string;
  stepKey: string;
  kind: string;
  requestHash: string;
  temporalAttempt: number;
}

export interface CostSummary {
  reportedDollars: number;
  unknownCostRequests: number;
  requestsSent: number;
  ledgerHits: number;
}

export class OperationLedger {
  constructor(private readonly db: Database) {}

  get(opKey: string): OperationRow | undefined {
    return this.db.prepare("SELECT * FROM operations WHERE op_key = ?").get(opKey) as OperationRow | undefined;
  }

  /**
   * Registers the operation if it is new and opens an attempt row. Attempts of
   * this operation still open from an earlier process are closed as
   * `interrupted`: their request may have been served and billed.
   */
  begin(a: BeginAttempt): { op: OperationRow; attemptId: number; interruptedAttempts: number } {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO operations (op_key, workflow_id, step_key, kind, request_hash, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(op_key) DO NOTHING`,
      )
      .run(a.opKey, a.workflowId, a.stepKey, a.kind, a.requestHash, now, now);
    this.db
      .prepare(
        `UPDATE attempts SET outcome = 'interrupted', cost_status = 'unknown', finished_at = ?
         WHERE op_key = ? AND outcome IS NULL`,
      )
      .run(now, a.opKey);
    const interrupted = this.db
      .prepare("SELECT COUNT(*) AS n FROM attempts WHERE op_key = ? AND outcome = 'interrupted'")
      .get(a.opKey) as { n: number };
    const res = this.db
      .prepare(
        `INSERT INTO attempts (op_key, workflow_id, temporal_attempt, worker_pid, started_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(a.opKey, a.workflowId, a.temporalAttempt, process.pid, now);
    return { op: this.get(a.opKey)!, attemptId: Number(res.lastInsertRowid), interruptedAttempts: interrupted.n };
  }

  finishAttempt(
    attemptId: number,
    f: { outcome: AttemptOutcome; costStatus: CostStatus; statusCode?: number; requestId?: string; costDollars?: number; errorCategory?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE attempts SET outcome = ?, cost_status = ?, status_code = ?, request_id = ?, cost_dollars = ?, error_category = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(f.outcome, f.costStatus, f.statusCode ?? null, f.requestId ?? null, f.costDollars ?? null, f.errorCategory ?? null, new Date().toISOString(), attemptId);
  }

  succeed(opKey: string, result: unknown, meta: { requestId?: string; costDollars?: number; externalId?: string } = {}): void {
    this.db
      .prepare(
        `UPDATE operations SET status = 'succeeded', result_json = ?, request_id = ?, cost_dollars = ?,
           external_id = COALESCE(?, external_id), updated_at = ? WHERE op_key = ?`,
      )
      .run(JSON.stringify(result), meta.requestId ?? null, meta.costDollars ?? null, meta.externalId ?? null, new Date().toISOString(), opKey);
  }

  setStatus(opKey: string, status: OperationStatus): void {
    this.db.prepare("UPDATE operations SET status = ?, updated_at = ? WHERE op_key = ?").run(status, new Date().toISOString(), opKey);
  }

  setExternalId(opKey: string, externalId: string): void {
    this.db.prepare("UPDATE operations SET external_id = ?, updated_at = ? WHERE op_key = ?").run(externalId, new Date().toISOString(), opKey);
  }

  /**
   * Records cost Exa reports later than the request that caused it, such as an
   * Agent run's total when the run finishes. Stored as a `usage` row: it adds
   * to reported cost but not to the request count.
   */
  recordUsage(opKey: string, workflowId: string, costDollars: number, requestId?: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO attempts (op_key, workflow_id, temporal_attempt, worker_pid, started_at, finished_at, outcome, cost_status, request_id, cost_dollars)
         VALUES (?, ?, 0, ?, ?, ?, 'usage', 'reported', ?, ?)`,
      )
      .run(opKey, workflowId, process.pid, now, now, requestId ?? null, costDollars);
  }

  attempts(opKey: string): Array<{ temporal_attempt: number; outcome: string | null; cost_status: string | null; worker_pid: number }> {
    return this.db.prepare("SELECT temporal_attempt, outcome, cost_status, worker_pid FROM attempts WHERE op_key = ? ORDER BY id").all(opKey) as never;
  }

  /** Exa cost picture for one workflow. Attempts still open count as unknown cost. LLM calls (kind `llm.*`) are kept out. */
  summary(workflowId: string): CostSummary {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN cost_status = 'reported' THEN cost_dollars END), 0)              AS reported,
           SUM(CASE WHEN cost_status = 'unknown' OR outcome IS NULL THEN 1 ELSE 0 END)            AS unknown,
           SUM(CASE WHEN outcome IS NULL OR outcome NOT IN ('ledger_hit', 'usage') THEN 1 ELSE 0 END) AS sent,
           SUM(CASE WHEN outcome = 'ledger_hit' THEN 1 ELSE 0 END)                                AS hits
         FROM attempts a WHERE a.workflow_id = ?
           AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.op_key = a.op_key AND o.kind LIKE 'llm.%')`,
      )
      .get(workflowId) as { reported: number; unknown: number | null; sent: number | null; hits: number | null };
    return {
      reportedDollars: Math.round(row.reported * 1e6) / 1e6,
      unknownCostRequests: row.unknown ?? 0,
      requestsSent: row.sent ?? 0,
      ledgerHits: row.hits ?? 0,
    };
  }
}
