import { describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { buildSummaryPrompt, checkCitations, classifyClaudeError, estimateClaudeCost, summaryConfig } from "../../src/lib/claude-summary";
import type { SourceRef } from "../../src/shared/types";

describe("checkCitations", () => {
  it("keeps valid citations, removes out-of-range ones, and splits lists", () => {
    const c = checkCitations("Alpha is true [1]. Beta [2, 9]. Gamma [0][3].", 3);
    expect(c.text).toBe("Alpha is true [1]. Beta [2]. Gamma [3].");
    expect(c.cited).toEqual([1, 2, 3]);
    expect(c.invalid).toEqual([0, 9]);
  });

  it("counts paragraphs and bullets with no citation", () => {
    const c = checkCitations("First paragraph that makes a claim with a source [1].\n\nSecond paragraph that makes a claim without any source.\n- a bullet point long enough to be counted as a claim [2]", 2);
    expect(c.uncitedParagraphs).toBe(1);
  });
});

describe("summaryConfig", () => {
  it("is on with an API key or auth token, off otherwise, and can be forced either way", () => {
    expect(summaryConfig({}).enabled).toBe(false);
    expect(summaryConfig({ ANTHROPIC_API_KEY: "x" }).enabled).toBe(true);
    expect(summaryConfig({ ANTHROPIC_AUTH_TOKEN: "x" }).enabled).toBe(true);
    expect(summaryConfig({ ANTHROPIC_API_KEY: "x", EXA_TEMPORAL_SUMMARY: "off" }).enabled).toBe(false);
    expect(summaryConfig({ EXA_TEMPORAL_SUMMARY: "claude" }).enabled).toBe(true);
    expect(summaryConfig({ ANTHROPIC_API_KEY: "x" })).toMatchObject({ model: "claude-opus-5-5", effort: "medium" });
  });
});

describe("classifyClaudeError", () => {
  const headers = (h: Record<string, string> = {}) => new Headers({ "request-id": "req_1", ...h });
  it("uses the SDK's typed errors", () => {
    expect(classifyClaudeError(new Anthropic.AuthenticationError(401, {}, "no", headers()))).toMatchObject({ type: "ClaudeAuthError", retryable: false, requestId: "req_1" });
    expect(classifyClaudeError(new Anthropic.BadRequestError(400, {}, "bad", headers()))).toMatchObject({ type: "ClaudeInvalidRequest", retryable: false });
    expect(classifyClaudeError(new Anthropic.RateLimitError(429, {}, "slow", headers({ "retry-after": "7" })))).toMatchObject({ type: "ClaudeRateLimited", retryable: true, retryAfterMs: 7000 });
    expect(classifyClaudeError(new Anthropic.InternalServerError(529, {}, "overloaded", headers()))).toMatchObject({ type: "ClaudeServerError", retryable: true, outcomeUnknown: true });
    expect(classifyClaudeError(new Anthropic.APIConnectionTimeoutError())).toMatchObject({ type: "ClaudeTimeout", retryable: true });
    expect(classifyClaudeError(new Anthropic.APIConnectionError({ message: "reset" }))).toMatchObject({ type: "ClaudeNetworkError", retryable: true });
  });
});

describe("buildSummaryPrompt", () => {
  it("numbers sources and clips page text", () => {
    const source = { url: "https://a.example", title: "A", highlights: ["  one\n two "], queryIndexes: [0] } as SourceRef;
    const p = buildSummaryPrompt("Why?", [{ n: 1, source, pageText: "x".repeat(5000) }]);
    expect(p).toContain('<source n="1">');
    expect(p).toContain("- one two");
    expect(p).toContain("x".repeat(3000) + " …");
    expect(p).not.toContain("x".repeat(3001));
  });
});

it("estimates Opus 5.5 cost at list price", () => {
  expect(estimateClaudeCost({ input_tokens: 1_000_000, output_tokens: 100_000 }, "claude-opus-5-5")).toBeCloseTo(6, 6);
  expect(estimateClaudeCost({ input_tokens: 1, output_tokens: 1 }, "claude-opus-4-8")).toBeUndefined();
});

it("strips markdown headings from highlights before they go into report bullets", async () => {
  const { oneLine } = await import("../../src/activities/synthesis");
  expect(oneLine("## 27.2.1. Where agents fit\n### Work moves  through\tstages")).toBe("27.2.1. Where agents fit Work moves through stages");
  expect(oneLine("C# is #1 in this list")).toBe("C# is #1 in this list");
});
