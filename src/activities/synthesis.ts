/**
 * Persists evidence and writes the report.
 *
 * The report body is extractive: every quote in it is a highlight or page
 * excerpt Exa returned, with a numbered citation, so it costs nothing and is
 * reproducible. When the worker has Anthropic credentials, `summarizeEvidence`
 * adds a Claude-written summary on top that cites the same numbers; citations
 * to sources that do not exist are removed, and a summary with no valid
 * citation is discarded.
 */
import { ApplicationFailure, Context } from "@temporalio/activity";
import Anthropic from "@anthropic-ai/sdk";
import type { CostReport, ResearchStatus, SourceRef, StepProgress, SummaryResult } from "../shared/types";
import { stableHash } from "../shared/research-plan";
import {
  ClaudeFailureType,
  SUMMARY_SYSTEM_PROMPT,
  buildSummaryPrompt,
  checkCitations,
  classifyClaudeError,
  estimateClaudeCost,
  summaryConfig,
} from "../lib/claude-summary";
import { redact } from "../lib/redact";
import type { ActivityDeps } from "./runtime";
import { opKeyFor, startHeartbeat, throwIfCancelled, workflowIdOf } from "./runtime";

export interface WriteReportInput {
  question: string;
  queries: string[];
  sources: SourceRef[];
  status: ResearchStatus;
  steps: StepProgress[];
  notes: string[];
  summary?: SummaryResult;
}

export interface SummarizeInput {
  question: string;
  sources: SourceRef[];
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

  /**
   * Asks Claude for a short cited summary of the stored evidence. Goes through
   * the operation ledger like the Exa calls, so a crash after Claude answered
   * does not pay for the summary twice.
   */
  async function summarizeEvidence(input: SummarizeInput): Promise<SummaryResult> {
    const config = deps.claude?.config ?? summaryConfig();
    if (!config.enabled) return { status: "skipped", reason: config.reason };
    if (input.sources.length === 0) return { status: "skipped", reason: "no sources" };

    const ctx = Context.current();
    const workflowId = workflowIdOf(ctx);
    const documents = new Map(deps.evidence.getDocuments(workflowId).map((d) => [d.url, d.text]));
    const items = input.sources.map((source, i) => ({ n: i + 1, source, pageText: documents.get(source.url) }));
    const prompt = buildSummaryPrompt(input.question, items);
    const requestHash = stableHash([config.model, config.effort, SUMMARY_SYSTEM_PROMPT, prompt]);
    const opKey = opKeyFor(workflowId, { stepKey: "summary", requestHash });
    const { op, attemptId } = deps.ledger.begin({ opKey, workflowId, stepKey: "summary", kind: "llm.claude.messages", requestHash, temporalAttempt: ctx.info.attempt });
    if (op.status === "succeeded" && op.result_json) {
      deps.ledger.finishAttempt(attemptId, { outcome: "ledger_hit", costStatus: "none", requestId: op.request_id ?? undefined });
      return { ...(JSON.parse(op.result_json) as SummaryResult), fromLedger: true };
    }

    const stopHeartbeat = startHeartbeat(ctx);
    const started = performance.now();
    try {
      // maxRetries 0: Temporal is the only retry layer, as for the Exa calls.
      const client = deps.claude?.factory?.() ?? new Anthropic({ maxRetries: 0, timeout: 170_000 });
      const stream = client.beta.messages.stream(
        {
          model: config.model,
          max_tokens: 64000,
          thinking: { type: "adaptive" },
          output_config: { effort: config.effort },
          // On a policy decline the API re-runs the request on Anthropic's recommended fallback model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: SUMMARY_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt }],
        },
        { signal: ctx.cancellationSignal },
      );
      const message = await stream.finalMessage();
      const requestId = stream.request_id ?? undefined;

      if (message.stop_reason === "refusal") {
        const category = message.stop_details?.category ?? "unspecified";
        deps.ledger.finishAttempt(attemptId, { outcome: "error", costStatus: "none", requestId, errorCategory: ClaudeFailureType.Refusal });
        throw ApplicationFailure.create({ type: ClaudeFailureType.Refusal, nonRetryable: true, message: `Claude declined to summarise (category: ${category})` });
      }
      const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const check = checkCitations(text, input.sources.length);
      if (check.cited.length === 0) {
        deps.ledger.finishAttempt(attemptId, { outcome: "error", costStatus: "none", requestId, errorCategory: ClaudeFailureType.Uncited });
        throw ApplicationFailure.create({ type: ClaudeFailureType.Uncited, nonRetryable: true, message: "Claude's summary cited no source, so it was discarded" });
      }
      const usage = message.usage;
      const result: SummaryResult = {
        status: "written",
        markdown: check.text,
        model: config.model,
        servedBy: message.model,
        requestId,
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        estimatedDollars: estimateClaudeCost(usage, message.model),
        cited: check.cited,
        removedCitations: check.invalid,
        uncitedParagraphs: check.uncitedParagraphs,
        truncated: message.stop_reason === "max_tokens",
      };
      deps.ledger.succeed(opKey, result, { requestId });
      deps.ledger.finishAttempt(attemptId, { outcome: "ok", costStatus: "none", requestId });
      deps.telemetry.emit({
        event: "llm.call",
        "temporal.workflow_id": workflowId,
        "temporal.attempt": ctx.info.attempt,
        ...deps.telemetry.base(),
        "gen_ai.system": "anthropic",
        "gen_ai.request.model": config.model,
        "gen_ai.response.model": message.model,
        "gen_ai.usage.input_tokens": usage.input_tokens,
        "gen_ai.usage.output_tokens": usage.output_tokens,
        outcome: "ok",
        duration_ms: Math.round(performance.now() - started),
      } as never);
      return result;
    } catch (error) {
      if (ctx.cancellationSignal.aborted) {
        deps.ledger.finishAttempt(attemptId, { outcome: "cancelled", costStatus: "unknown", errorCategory: "cancelled" });
        throwIfCancelled(ctx);
      }
      if ((error as Error)?.name === "ApplicationFailure") throw error;
      const c = classifyClaudeError(error);
      deps.ledger.finishAttempt(attemptId, { outcome: "error", costStatus: c.outcomeUnknown ? "unknown" : "none", statusCode: c.status, requestId: c.requestId, errorCategory: c.type });
      deps.telemetry.emit({
        event: "llm.call",
        "temporal.workflow_id": workflowId,
        "temporal.attempt": ctx.info.attempt,
        ...deps.telemetry.base(),
        "gen_ai.system": "anthropic",
        "gen_ai.request.model": config.model,
        outcome: "error",
        "error.type": c.type,
        "http.response.status_code": c.status,
        duration_ms: Math.round(performance.now() - started),
      } as never);
      throw ApplicationFailure.create({
        type: c.type,
        nonRetryable: !c.retryable,
        message: redact(`Claude ${c.status ?? ""} ${c.message}`.replace(/\s+/g, " ").trim()),
        nextRetryDelay: c.retryAfterMs,
        details: [{ status: c.status, requestId: c.requestId }],
      });
    } finally {
      stopHeartbeat();
    }
  }

  return { persistSources, summarizeEvidence, writeReport };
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
  lines.push(`Workflow \`${r.workflowId}\` · status **${r.status}** · ${r.sources.length} sources from ${r.queries.length} searches`, "");
  if (r.notes.length) lines.push(...r.notes.map((n) => `> ${n}`), "");

  const sm = r.summary;
  if (sm?.status === "written" && sm.markdown) {
    lines.push("## Summary", "", sm.markdown, "");
    const via = sm.servedBy && sm.servedBy !== sm.model ? `${sm.model}, answered by ${sm.servedBy} after a server-side fallback` : sm.model;
    const extras = [
      sm.removedCitations?.length ? `${sm.removedCitations.length} citation(s) to nonexistent sources removed` : "",
      sm.uncitedParagraphs ? `${sm.uncitedParagraphs} paragraph(s) without a citation` : "",
      sm.truncated ? "output hit max_tokens" : "",
    ].filter(Boolean);
    lines.push(
      `_Written by Claude (${via}) from the sources below only; each [n] is a numbered source. ` +
        `Check claims against the quotes before relying on them.${extras.length ? ` Checks: ${extras.join("; ")}.` : ""}_`,
      "",
    );
  }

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
    lines.push(`Found by searches ${s.queryIndexes.map((q) => `#${q + 1}`).join(", ")} · Exa request \`${s.requestId ?? "n/a"}\``, "");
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
  if (sm?.status === "written") {
    lines.push(
      `Summary: ${sm.inputTokens ?? "?"} input and ${sm.outputTokens ?? "?"} output tokens` +
        `${sm.estimatedDollars !== undefined ? `, about $${sm.estimatedDollars.toFixed(4)} at list price` : ""} (Claude, billed separately from Exa)` +
        `${sm.requestId ? `, request \`${sm.requestId}\`` : ""}${sm.fromLedger ? ", reused from the ledger" : ""}.`,
      "",
    );
  } else if (sm?.reason) {
    lines.push(`Summary: none, the report is extractive only (${sm.reason}).`, "");
  }
  return lines.join("\n");
}

/** Cuts at a sentence or word boundary near `max` characters. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = cut.lastIndexOf(". ");
  return (sentence > max * 0.5 ? cut.slice(0, sentence + 1) : cut.slice(0, cut.lastIndexOf(" "))) + " …";
}

/** One line of plain text: page highlights often carry markdown headings (`## 2.1 …`), which would render as headings inside a bullet. */
export function oneLine(text: string): string {
  return text.replace(/(^|\n)\s*#{1,6}\s+/g, "$1").replace(/\s+/g, " ").trim();
}
