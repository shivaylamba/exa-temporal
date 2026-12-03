/**
 * Persists evidence and writes the report.
 *
 * The report is extractive: every sentence in it is a highlight or page
 * excerpt Exa returned, with a numbered citation. No LLM is involved, so it
 * costs nothing and is reproducible. To add an LLM-written summary, call the
 * model in another activity that reads the same evidence.
 */
import { Context } from "@temporalio/activity";
import type { CostReport, ResearchStatus, SourceRef, StepProgress } from "../shared/types";
import type { ActivityDeps } from "./runtime";
import { workflowIdOf } from "./runtime";

export interface WriteReportInput {
  question: string;
  queries: string[];
  sources: SourceRef[];
  status: ResearchStatus;
  steps: StepProgress[];
  notes: string[];
}

export function createSynthesisActivities(deps: ActivityDeps) {
  async function persistSources(input: { sources: SourceRef[] }): Promise<{ saved: number }> {
    deps.evidence.saveSources(workflowIdOf(Context.current()), input.sources);
    return { saved: input.sources.length };
  }

  async function writeReport(input: WriteReportInput): Promise<{ reportPath: string; reportMarkdown: string; cost: CostReport }> {
    const workflowId = workflowIdOf(Context.current());
    const documents = new Map(deps.evidence.getDocuments(workflowId).map((d) => [d.url, d]));
    const summary = deps.ledger.summary(workflowId);
    const cost: CostReport = { reportedDollars: summary.reportedDollars, unknownCostRequests: summary.unknownCostRequests };
    const markdown = renderReport({ ...input, workflowId, documents, cost, requestsSent: summary.requestsSent, ledgerHits: summary.ledgerHits });
    const reportPath = deps.evidence.writeReport(workflowId, markdown);
    deps.evidence.saveRun(workflowId, input.question, input.status, reportPath, { ...input, cost });
    return { reportPath, reportMarkdown: markdown, cost };
  }

  return { persistSources, writeReport };
}

function renderReport(r: WriteReportInput & {
  workflowId: string;
  documents: Map<string, { text: string; request_id: string | null }>;
  cost: CostReport;
  requestsSent: number;
  ledgerHits: number;
}): string {
  const lines: string[] = [];
  lines.push(`# ${r.question}`, "");
  lines.push(`Workflow \`${r.workflowId}\` · status **${r.status}** · ${r.sources.length} sources from ${r.queries.length} queries`, "");
  if (r.notes.length) lines.push(...r.notes.map((n) => `> ${n}`), "");

  lines.push("## Key evidence", "");
  r.sources.forEach((s, i) => {
    const quote = s.highlights[0] ?? r.documents.get(s.url)?.text.slice(0, 300);
    if (quote) lines.push(`- ${clip(oneLine(quote), 280)} [${i + 1}]`);
  });
  lines.push("");

  lines.push("## Sources", "");
  r.sources.forEach((s, i) => {
    const meta = [s.publishedDate?.slice(0, 10), s.author].filter(Boolean).join(" · ");
    lines.push(`### [${i + 1}] ${s.title ?? s.url}`);
    lines.push(`${s.url}${meta ? ` — ${meta}` : ""}`);
    lines.push(`Found by queries ${s.queryIndexes.map((q) => `#${q + 1}`).join(", ")} · Exa request \`${s.requestId ?? "n/a"}\``, "");
    for (const h of s.highlights.slice(0, 3)) lines.push(`> ${clip(oneLine(h), 600)}`, "");
    const doc = r.documents.get(s.url);
    if (doc) lines.push(`<details><summary>Page text (${doc.text.length} characters stored)</summary>\n\n${doc.text.slice(0, 1200)}${doc.text.length > 1200 ? " …" : ""}\n\n</details>`, "");
  });

  lines.push("## How this was produced", "");
  lines.push("| Step | Status | Exa request | Cost | From ledger |", "|---|---|---|---|---|");
  for (const s of r.steps) {
    lines.push(`| ${s.label.replace(/\|/g, "\\|")} | ${s.status}${s.error ? `: ${s.error.replace(/\|/g, "\\|").slice(0, 80)}` : ""} | ${s.requestId ? `\`${s.requestId}\`` : "—"} | ${s.costDollars !== undefined ? `$${s.costDollars.toFixed(4)}` : "—"} | ${s.fromLedger ? "yes" : ""} |`);
  }
  lines.push("");
  lines.push(
    `Cost reported by Exa: **$${r.cost.reportedDollars.toFixed(4)}**. ` +
      `Requests sent: ${r.requestsSent}; answered from the ledger without a request: ${r.ledgerHits}; ` +
      `requests whose cost is unknown (sent, never answered): ${r.cost.unknownCostRequests}.`,
  );
  lines.push("");
  return lines.join("\n");
}

/** Cuts at a sentence or word boundary near `max` characters. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = cut.lastIndexOf(". ");
  return (sentence > max * 0.5 ? cut.slice(0, sentence + 1) : cut.slice(0, cut.lastIndexOf(" "))) + " …";
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
