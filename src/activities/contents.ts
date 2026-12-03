import { integrationHeaders } from "../lib/exa-client";
import { stableHash } from "../shared/research-plan";
import type { ContentsActivityInput, ContentsActivityResult } from "../shared/types";
import { runExaStep, type ActivityDeps } from "./runtime";

/**
 * Fetches page text for known URLs with one `/contents` call. The text goes
 * to the evidence store; the activity returns only what was stored, so large
 * documents never enter workflow history.
 */
export function createContentsActivity(deps: ActivityDeps) {
  return async function getContentsActivity(input: ContentsActivityInput): Promise<ContentsActivityResult> {
    const request = { urls: input.urls, text: { maxCharacters: input.maxCharacters } };
    const { value, fromLedger, interruptedAttempts } = await runExaStep(
      deps,
      { operation: "contents", stepKey: input.stepKey, requestHash: stableHash(request) },
      async ({ exa, signal, workflowId }) => {
        const response = await exa.getContents(request.urls, { text: request.text }, {
          signal,
          timeout: input.requestTimeoutMs ?? 30_000,
          headers: integrationHeaders(),
        });
        const stored: ContentsActivityResult["stored"] = [];
        for (const r of response.results) {
          const text = (r as { text?: string }).text ?? "";
          if (!text) continue;
          deps.evidence.saveDocument(workflowId, r.url, text, response.requestId);
          stored.push({ url: r.url, characters: text.length });
        }
        const failed = ((response as { statuses?: Array<{ id: string; status: string; error?: { tag?: string } | null }> }).statuses ?? [])
          .filter((s) => s.status !== "success")
          .map((s) => ({ url: s.id, error: s.error?.tag ?? s.status }));
        const value = { requestId: response.requestId, costDollars: response.costDollars?.total, stored, failed };
        return { value, requestId: response.requestId, costDollars: response.costDollars?.total };
      },
    );
    return { ...value, fromLedger, interruptedAttempts };
  };
}
