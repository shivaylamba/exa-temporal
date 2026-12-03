import { integrationHeaders } from "../lib/exa-client";
import { stableHash } from "../shared/research-plan";
import type { SearchActivityInput, SearchActivityResult } from "../shared/types";
import { runExaStep, type ActivityDeps } from "./runtime";

export function createSearchActivity(deps: ActivityDeps) {
  return async function searchActivity(input: SearchActivityInput): Promise<SearchActivityResult> {
    const request = { query: input.query, type: "auto" as const, numResults: input.numResults, contents: { highlights: true as const } };
    const { value, fromLedger, interruptedAttempts } = await runExaStep(
      deps,
      { operation: "search", stepKey: input.stepKey, requestHash: stableHash(request), queryForLogs: input.query },
      async ({ exa, signal }) => {
        const { query, ...options } = request;
        const response = await exa.search(query, options, {
          signal,
          timeout: input.requestTimeoutMs ?? 20_000,
          headers: integrationHeaders(),
        });
        const value: Omit<SearchActivityResult, "fromLedger" | "interruptedAttempts"> = {
          query: input.query,
          requestId: response.requestId,
          costDollars: response.costDollars?.total,
          resolvedSearchType: (response as { resolvedSearchType?: string }).resolvedSearchType,
          results: response.results.map((r) => ({
            url: r.url,
            title: r.title ?? null,
            publishedDate: r.publishedDate ?? null,
            author: r.author ?? null,
            highlights: (r as { highlights?: string[] }).highlights ?? [],
          })),
        };
        return { value, requestId: response.requestId, costDollars: response.costDollars?.total };
      },
    );
    return { ...value, fromLedger, interruptedAttempts };
  };
}
