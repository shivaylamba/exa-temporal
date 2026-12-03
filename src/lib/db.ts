/**
 * Opens the local SQLite database that holds the operation ledger and the
 * evidence store. Uses Node's built-in `node:sqlite` (Node 22.5+), so there is
 * no native dependency to build.
 *
 * SQLite on local disk is right for one worker host, which is what the
 * quickstart runs. With several worker hosts, put the same tables in a shared
 * database (Postgres, etc.): the ledger only helps if every worker that can
 * retry an activity sees it.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

export type Database = DatabaseSyncType;

let DatabaseSyncCtor: typeof DatabaseSyncType | undefined;

function loadSqlite(): typeof DatabaseSyncType {
  if (DatabaseSyncCtor) return DatabaseSyncCtor;
  // node:sqlite prints an ExperimentalWarning when it loads; keep it out of the demo output.
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes("SQLite")) return;
    return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    DatabaseSyncCtor = (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
  } finally {
    process.emitWarning = original;
  }
  return DatabaseSyncCtor;
}

export function resolveDataDir(dir?: string): string {
  return path.resolve(dir ?? process.env.EXA_TEMPORAL_DATA_DIR ?? ".data");
}

const opened = new Map<string, Database>();

export function openDatabase(dataDir?: string): Database {
  const dir = resolveDataDir(dataDir);
  const file = path.join(dir, "exa-temporal.db");
  const existing = opened.get(file);
  if (existing) return existing;
  mkdirSync(dir, { recursive: true });
  const DatabaseSync = loadSqlite();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  db.exec(SCHEMA);
  opened.set(file, db);
  return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS operations (
  op_key        TEXT PRIMARY KEY,
  workflow_id   TEXT NOT NULL,
  step_key      TEXT NOT NULL,
  kind          TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status        TEXT NOT NULL,           -- pending | succeeded | failed | ambiguous
  result_json   TEXT,
  external_id   TEXT,                    -- e.g. Agent run ID
  request_id    TEXT,
  cost_dollars  REAL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS operations_workflow ON operations(workflow_id);

CREATE TABLE IF NOT EXISTS attempts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  op_key           TEXT NOT NULL,
  workflow_id      TEXT NOT NULL,
  temporal_attempt INTEGER NOT NULL,
  worker_pid       INTEGER NOT NULL,
  started_at       TEXT NOT NULL,
  finished_at      TEXT,
  outcome          TEXT,                 -- ok | error | cancelled | interrupted | ledger_hit; NULL while in flight
  cost_status      TEXT,                 -- reported | unknown | none
  status_code      INTEGER,
  request_id       TEXT,
  cost_dollars     REAL,
  error_category   TEXT
);
CREATE INDEX IF NOT EXISTS attempts_op ON attempts(op_key);
CREATE INDEX IF NOT EXISTS attempts_workflow ON attempts(workflow_id);

CREATE TABLE IF NOT EXISTS sources (
  workflow_id        TEXT NOT NULL,
  url                TEXT NOT NULL,
  title              TEXT,
  published_date     TEXT,
  author             TEXT,
  highlights_json    TEXT NOT NULL,
  query_indexes_json TEXT NOT NULL,
  request_id         TEXT,
  PRIMARY KEY (workflow_id, url)
);

CREATE TABLE IF NOT EXISTS documents (
  workflow_id  TEXT NOT NULL,
  url          TEXT NOT NULL,
  text         TEXT NOT NULL,
  characters   INTEGER NOT NULL,
  request_id   TEXT,
  retrieved_at TEXT NOT NULL,
  PRIMARY KEY (workflow_id, url)
);

CREATE TABLE IF NOT EXISTS runs (
  workflow_id  TEXT PRIMARY KEY,
  question     TEXT NOT NULL,
  status       TEXT NOT NULL,
  report_path  TEXT,
  result_json  TEXT,
  updated_at   TEXT NOT NULL
);
`;
