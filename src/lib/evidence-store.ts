/**
 * Evidence store: sources, page text and reports, keyed by workflow ID.
 *
 * Page text goes here instead of into workflow history. Temporal stores every
 * activity result in history (2 MB per payload, and history is replayed on
 * every recovery), so activities return references and counts, not documents.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Database } from "./db";
import type { SourceRef } from "../shared/types";

export class EvidenceStore {
  constructor(
    private readonly db: Database,
    private readonly dataDir: string,
  ) {}

  saveSources(workflowId: string, sources: SourceRef[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO sources (workflow_id, url, title, published_date, author, highlights_json, query_indexes_json, request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workflow_id, url) DO UPDATE SET title = excluded.title, highlights_json = excluded.highlights_json,
         query_indexes_json = excluded.query_indexes_json, request_id = excluded.request_id`,
    );
    for (const s of sources) {
      stmt.run(workflowId, s.url, s.title ?? null, s.publishedDate ?? null, s.author ?? null, JSON.stringify(s.highlights), JSON.stringify(s.queryIndexes), s.requestId ?? null);
    }
  }

  saveDocument(workflowId: string, url: string, text: string, requestId?: string): void {
    this.db
      .prepare(
        `INSERT INTO documents (workflow_id, url, text, characters, request_id, retrieved_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow_id, url) DO UPDATE SET text = excluded.text, characters = excluded.characters,
           request_id = excluded.request_id, retrieved_at = excluded.retrieved_at`,
      )
      .run(workflowId, url, text, text.length, requestId ?? null, new Date().toISOString());
  }

  getDocuments(workflowId: string): Array<{ url: string; text: string; request_id: string | null }> {
    return this.db.prepare("SELECT url, text, request_id FROM documents WHERE workflow_id = ?").all(workflowId) as never;
  }

  getSources(workflowId: string): SourceRef[] {
    const rows = this.db.prepare("SELECT * FROM sources WHERE workflow_id = ?").all(workflowId) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      url: r.url!,
      title: r.title,
      publishedDate: r.published_date,
      author: r.author,
      highlights: JSON.parse(r.highlights_json!),
      queryIndexes: JSON.parse(r.query_indexes_json!),
      requestId: r.request_id ?? undefined,
    }));
  }

  saveRun(workflowId: string, question: string, status: string, reportPath: string | null, result: unknown): void {
    this.db
      .prepare(
        `INSERT INTO runs (workflow_id, question, status, report_path, result_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow_id) DO UPDATE SET status = excluded.status, report_path = excluded.report_path,
           result_json = excluded.result_json, updated_at = excluded.updated_at`,
      )
      .run(workflowId, question, status, reportPath, JSON.stringify(result), new Date().toISOString());
  }

  writeReport(workflowId: string, markdown: string): string {
    const dir = path.join(this.dataDir, "reports");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${workflowId.replace(/[^a-zA-Z0-9._-]/g, "_")}.md`);
    writeFileSync(file, markdown);
    return file;
  }
}
