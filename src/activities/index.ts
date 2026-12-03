import { openDatabase, resolveDataDir } from "../lib/db";
import { OperationLedger } from "../lib/operation-ledger";
import { EvidenceStore } from "../lib/evidence-store";
import { Telemetry } from "../lib/telemetry";
import { createSearchActivity } from "./search";
import { createContentsActivity } from "./contents";
import { createAgentActivities } from "./agent";
import { createSynthesisActivities } from "./synthesis";
import type { ActivityDeps } from "./runtime";

export type { ActivityDeps } from "./runtime";

export function createActivities(deps: ActivityDeps) {
  return {
    searchActivity: createSearchActivity(deps),
    getContentsActivity: createContentsActivity(deps),
    ...createAgentActivities(deps),
    ...createSynthesisActivities(deps),
  };
}

export type Activities = ReturnType<typeof createActivities>;

/** Default dependencies: SQLite and telemetry under EXA_TEMPORAL_DATA_DIR (default `.data`). */
export function createDefaultDeps(opts: { dataDir?: string; telemetry?: Telemetry } = {}): ActivityDeps {
  const dataDir = resolveDataDir(opts.dataDir);
  const db = openDatabase(dataDir);
  return {
    ledger: new OperationLedger(db),
    evidence: new EvidenceStore(db, dataDir),
    telemetry: opts.telemetry ?? new Telemetry({ dataDir }),
  };
}
