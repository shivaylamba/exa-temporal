/**
 * Test-only fault injection, off unless EXA_TEMPORAL_FAULT is set.
 *
 *   EXA_TEMPORAL_FAULT=after-ledger-write:search:1
 *
 * kills the worker process (SIGKILL, no cleanup) right after the ledger has
 * stored the answer for step `search:1` and before Temporal hears about it.
 * That is the window in which Temporal alone would pay for the request twice.
 */
export type FaultPoint = "after-ledger-write";

const spec = process.env.EXA_TEMPORAL_FAULT;

export function maybeInjectFault(point: FaultPoint, stepKey: string): void {
  if (!spec) return;
  const [p, ...rest] = spec.split(":");
  if (p === point && rest.join(":") === stepKey) {
    process.stderr.write(`[fault] ${point} ${stepKey}: killing worker pid ${process.pid}\n`);
    process.kill(process.pid, "SIGKILL");
  }
}
