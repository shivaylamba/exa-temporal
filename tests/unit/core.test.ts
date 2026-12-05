import { describe, expect, it } from "vitest";
import { ExaAbortError, ExaError, ExaTimeoutError } from "exa-js";
import { classifyExaError, toApplicationFailure } from "../../src/lib/error-classifier";
import { parseRetryAfter, createExaClient } from "../../src/lib/exa-client";
import { redact, redactDeep, registerSecret } from "../../src/lib/redact";
import { canonicalJson, legacyPlanQueries, mergeSources, normalizeUrl, planSearches, resolveLimits, stableHash } from "../../src/shared/research-plan";
import { openDatabase } from "../../src/lib/db";
import { OperationLedger } from "../../src/lib/operation-ledger";
import { tempDataDir } from "../helpers/harness";

describe("error classification", () => {
  const cases: Array<[string, unknown, string, boolean]> = [
    ["401", new ExaError("bad key", 401), "ExaAuthError", false],
    ["403", new ExaError("forbidden", 403), "ExaAuthError", false],
    ["402", new ExaError("no credits", 402), "ExaPaymentRequired", false],
    ["400", new ExaError("bad", 400), "ExaInvalidRequest", false],
    ["422", new ExaError("bad", 422), "ExaInvalidRequest", false],
    ["429", new ExaError("slow down", 429), "ExaRateLimited", true],
    ["500", new ExaError("boom", 500), "ExaServerError", true],
    ["503", new ExaError("busy", 503), "ExaServerError", true],
    ["sdk timeout", new ExaTimeoutError(20_000, "/search"), "ExaTimeout", true],
    ["network", Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ECONNREFUSED 127.0.0.1:1") }), "ExaNetworkError", true],
    ["unknown", new Error("weird"), "ExaUnknownError", true],
  ];
  it.each(cases)("%s", (_name, error, type, retryable) => {
    const c = classifyExaError(error);
    expect(c.failureType).toBe(type);
    expect(c.retryable).toBe(retryable);
    expect(toApplicationFailure(c, { operation: "search" }).nonRetryable).toBe(!retryable);
  });

  it("checks timeouts before generic ExaError (ExaTimeoutError extends ExaError)", () => {
    expect(classifyExaError(new ExaTimeoutError(1, "/x")).category).toBe("timeout");
  });

  it("marks requests that were sent and never answered as unknown-outcome", () => {
    expect(classifyExaError(new ExaTimeoutError(1, "/x")).outcomeUnknown).toBe(true);
    expect(classifyExaError(new ExaError("bad", 400)).outcomeUnknown).toBe(false);
    expect(classifyExaError(new ExaAbortError()).category).toBe("cancelled");
  });

  it("carries Retry-After into the next retry delay, and gives up when it is past the deadline", () => {
    const c = classifyExaError(new ExaError("slow", 429), { status: 429, retryAfterMs: 3000, url: "", method: "POST", durationMs: 1 });
    expect(c.retryAfterMs).toBe(3000);
    const soon = toApplicationFailure(c, { operation: "search", remainingMs: 60_000 });
    expect(soon.nonRetryable).toBe(false);
    expect(soon.nextRetryDelay).toBe(3000);
    const late = toApplicationFailure(c, { operation: "search", remainingMs: 2000 });
    expect(late.nonRetryable).toBe(true);
  });

  it("puts status and request ID in the failure", () => {
    const err = new ExaError("bad key", 401, undefined, "/search", { requestId: "req_123", tag: "INVALID_API_KEY" });
    const f = toApplicationFailure(classifyExaError(err), { operation: "search" });
    expect(f.message).toContain("HTTP 401");
    expect(f.message).toContain("req_123");
    expect(f.details?.[0]).toMatchObject({ requestId: "req_123", tag: "INVALID_API_KEY", statusCode: 401 });
  });
});

describe("Retry-After parsing", () => {
  it("parses seconds and HTTP dates", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter("0.5")).toBe(500);
    expect(parseRetryAfter(new Date(1_000_000 + 4000).toUTCString(), 1_000_000)).toBe(4000);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe("redaction", () => {
  it("removes registered keys and header-shaped secrets", () => {
    registerSecret("sk-unit-test-secret-123456");
    expect(redact("error for sk-unit-test-secret-123456")).toBe("error for [REDACTED]");
    expect(redact('{"x-api-key":"abc123"}')).toBe('{"x-api-key":"[REDACTED]"}');
    expect(redact("Authorization: Bearer tok_abc")).toBe("Authorization: Bearer [REDACTED]");
    expect(redactDeep({ apiKey: "x", nested: { msg: "sk-unit-test-secret-123456" } })).toEqual({ apiKey: "[REDACTED]", nested: { msg: "[REDACTED]" } });
  });

  it("registers the key whenever a client is created", () => {
    createExaClient({ apiKey: "explicit-key-not-from-env-999" });
    expect(redact("oops explicit-key-not-from-env-999")).toBe("oops [REDACTED]");
  });
});

describe("research planning (pure, replay-safe)", () => {
  it("validates and bounds limits", () => {
    expect(resolveLimits({ question: "abc" }).maxQueries).toBe(3);
    expect(() => resolveLimits({ question: "x" })).toThrow(/question/);
    expect(() => resolveLimits({ question: "abc", limits: { maxQueries: 11 } })).toThrow(/maxQueries/);
    expect(() => resolveLimits({ question: "abc", limits: { maxCostDollars: 0 } })).toThrow(/maxCostDollars/);
  });

  it("plans searches that differ by Exa parameters, not by words added to the question", () => {
    const now = Date.parse("2026-12-05T10:00:00Z");
    const plan = planSearches("  how do   teams retry? ", 5, now);
    expect(plan.map((p) => p.query)).toEqual(Array(5).fill("how do teams retry?"));
    expect(plan.map((p) => p.angle)).toEqual(["", "published since 2025-12-05", "news", "articles and papers", "personal sites and blogs"]);
    expect(plan[1].filters.startPublishedDate).toBe("2025-12-05T00:00:00.000Z");
    expect(plan.map((p) => p.filters.category)).toEqual([undefined, undefined, "news", "publication", "personal site"]);
    for (const p of plan) expect(p.filters.objective).toContain('"how do teams retry?"');
    expect(planSearches("q", 10, now)).toHaveLength(5); // five angles, however many are allowed
    expect(planSearches("q", 2, now)).toEqual(planSearches("q", 2, now)); // same workflow time, same plan
  });

  it("uses the caller's queries, deduplicated, with the objective", () => {
    const plan = planSearches("why?", 5, 0, ["a", "A", "b"]);
    expect(plan.map((p) => [p.query, p.angle])).toEqual([["a", ""], ["b", ""]]);
    expect(plan[0].filters).toEqual({ objective: expect.stringContaining('"why?"') });
  });

  it("keeps the old planner for runs recorded before the change", () => {
    expect(legacyPlanQueries("temporal", 3)).toEqual(["temporal", "temporal official documentation", "temporal recent developments"]);
  });

  it("normalizes URLs for deduplication", () => {
    expect(normalizeUrl("HTTPS://www.Example.com/a/?utm_source=x&id=2#frag")).toBe("https://example.com/a?id=2");
    expect(normalizeUrl("https://example.com/a/")).toBe(normalizeUrl("https://example.com/a"));
  });

  it("ranks sources found by more queries first and merges their highlights", () => {
    const r = (urls: string[]) => ({ query: "q", fromLedger: false, interruptedAttempts: 0, results: urls.map((url) => ({ url, title: url, highlights: [`h:${url}`] })) });
    const merged = mergeSources(
      [
        { index: 1, result: r(["https://b.com", "https://shared.com"]) },
        { index: 0, result: r(["https://a.com", "https://www.shared.com/"]) },
      ],
      10,
    );
    expect(merged.map((s) => s.url)).toEqual(["https://www.shared.com/", "https://a.com", "https://b.com"]);
    expect(merged[0].queryIndexes).toEqual([0, 1]);
  });

  it("hashes independent of key order", () => {
    expect(stableHash({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(stableHash({ b: [1, { d: 3, c: 2 }], a: 1 }));
    expect(stableHash({ a: 1 })).not.toBe(stableHash({ a: 2 }));
    expect(canonicalJson({ b: 1, a: undefined })).toBe('{"b":1}');
  });
});

describe("operation ledger", () => {
  it("marks attempts left open by a dead process as interrupted, with unknown cost", () => {
    const ledger = new OperationLedger(openDatabase(tempDataDir("ledger-unit")));
    const base = { opKey: "wf/search:0/h", workflowId: "wf", stepKey: "search:0", kind: "search", requestHash: "h" };
    ledger.begin({ ...base, temporalAttempt: 1 }); // process dies here
    const second = ledger.begin({ ...base, temporalAttempt: 2 });
    expect(second.interruptedAttempts).toBe(1);
    ledger.succeed(base.opKey, { ok: true }, { costDollars: 0.005, requestId: "r1" });
    ledger.finishAttempt(second.attemptId, { outcome: "ok", costStatus: "reported", costDollars: 0.005 });
    const third = ledger.begin({ ...base, temporalAttempt: 3 });
    expect(third.op.status).toBe("succeeded");
    ledger.finishAttempt(third.attemptId, { outcome: "ledger_hit", costStatus: "none" });
    expect(ledger.summary("wf")).toEqual({ reportedDollars: 0.005, unknownCostRequests: 1, requestsSent: 2, ledgerHits: 1 });
  });
});
