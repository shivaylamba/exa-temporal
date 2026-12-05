/**
 * Pure helpers used inside the research workflow. No I/O, no clocks, no
 * randomness: workflow code must produce the same commands on every replay.
 */
import type { PlannedSearch, ResearchInput, ResearchLimits, SearchFilters, SourceRef, SearchActivityResult } from "./types";

export const DEFAULT_LIMITS: Required<ResearchLimits> = {
  maxQueries: 3,
  maxSources: 8,
  resultsPerQuery: 5,
  maxCostDollars: 0.1,
  estimatedSearchCostDollars: 0.01,
  estimatedContentsCostPerUrlDollars: 0.002,
  maxDurationSeconds: 300,
  maxConcurrent: 3,
  fetchContents: true,
  maxCharactersPerSource: 4000,
};

const HARD_CAPS = { maxQueries: 10, maxSources: 25, resultsPerQuery: 25, maxConcurrent: 10 };

export class InvalidResearchInput extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidResearchInput";
  }
}

/** Fills defaults and rejects input that would make the workflow unbounded. */
export function resolveLimits(input: ResearchInput): Required<ResearchLimits> {
  if (typeof input?.question !== "string" || input.question.trim().length < 3) {
    throw new InvalidResearchInput("question must be a string of at least 3 characters");
  }
  if (input.question.length > 2000) throw new InvalidResearchInput("question must be at most 2000 characters");
  const limits = { ...DEFAULT_LIMITS, ...stripUndefined(input.limits ?? {}) };
  for (const [name, cap] of Object.entries(HARD_CAPS)) {
    const value = limits[name as keyof typeof HARD_CAPS];
    if (!Number.isInteger(value) || value < 1 || value > cap) {
      throw new InvalidResearchInput(`limits.${name} must be an integer from 1 to ${cap}, got ${value}`);
    }
  }
  if (!(limits.maxCostDollars > 0)) throw new InvalidResearchInput("limits.maxCostDollars must be > 0");
  if (!(limits.maxDurationSeconds > 0)) throw new InvalidResearchInput("limits.maxDurationSeconds must be > 0");
  if (input.queries && (!Array.isArray(input.queries) || input.queries.some((q) => typeof q !== "string" || !q.trim()))) {
    throw new InvalidResearchInput("queries must be non-empty strings");
  }
  return limits;
}

/**
 * Deterministic search planner. Every search sends the question itself, which
 * is what Exa's search is built for, and differs only in Exa parameters:
 *
 *   1. the whole web;
 *   2. pages published in the last 12 months;
 *   3. news coverage (`category: "news"`);
 *   4. articles and papers (`category: "publication"`);
 *   5. first-hand writing on personal sites and blogs (`category: "personal site"`).
 *
 * Each carries an `objective` that tells Exa what the search is for. `nowMs`
 * is workflow time, so the plan is the same on replay. Explicit queries replace
 * the plan and keep the objective. Swap in an LLM planner by running it in an
 * activity that returns the same shape.
 */
export function planSearches(question: string, maxQueries: number, nowMs: number, explicit?: string[]): PlannedSearch[] {
  const q = question.trim().replace(/\s+/g, " ");
  const objective = `Find sources that help answer this question: "${q}". Prefer pages that address it directly, and primary sources over aggregators and listings.`;
  if (explicit?.length) {
    return dedupeStrings(explicit.map((s) => s.trim()))
      .slice(0, maxQueries)
      .map((query) => ({ query, angle: "", filters: { objective } }));
  }
  const since = new Date(nowMs - 365 * 86_400_000).toISOString().slice(0, 10);
  const angles: Array<[string, SearchFilters]> = [
    ["", {}],
    [`published since ${since}`, { startPublishedDate: `${since}T00:00:00.000Z` }],
    ["news", { category: "news" }],
    ["articles and papers", { category: "publication" }],
    ["personal sites and blogs", { category: "personal site" }],
  ];
  return angles.slice(0, maxQueries).map(([angle, filters]) => ({ query: q, angle, filters: { objective, ...filters } }));
}

/**
 * The planner before `planSearches`: the question plus fixed suffixes. Kept so
 * that runs started before the change replay with the searches they recorded.
 */
export function legacyPlanQueries(question: string, maxQueries: number, explicit?: string[]): string[] {
  const q = question.trim().replace(/\s+/g, " ");
  const candidates = explicit?.length
    ? explicit.map((s) => s.trim())
    : [
        q,
        `${q} official documentation`,
        `${q} recent developments`,
        `${q} production experience and lessons learned`,
        `${q} comparison and alternatives`,
        `${q} benchmarks`,
        `${q} common problems`,
        `${q} tutorial`,
        `${q} research paper`,
        `${q} GitHub`,
      ];
  return dedupeStrings(candidates).slice(0, maxQueries);
}

/** Lowercases scheme and host, drops fragments, tracking parameters and trailing slashes. */
export function normalizeUrl(raw: string): string {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?/i.exec(raw.trim());
  if (!match) return raw.trim();
  const [, scheme, host, path, query] = match;
  const kept = (query ?? "")
    .replace(/^\?/, "")
    .split("&")
    .filter((p) => p && !/^(utm_[a-z]+|ref|ref_src|fbclid|gclid)=/i.test(p))
    .join("&");
  const cleanHost = host.toLowerCase().replace(/^www\./, "");
  const cleanPath = path.replace(/\/+$/, "");
  return `${scheme.toLowerCase()}://${cleanHost}${cleanPath}${kept ? `?${kept}` : ""}`;
}

/**
 * Merges search results into one ranked, deduplicated source list. Sources
 * returned by more queries rank first; ties keep the order they were found.
 */
export function mergeSources(searches: Array<{ index: number; result: SearchActivityResult }>, maxSources: number): SourceRef[] {
  const byUrl = new Map<string, SourceRef & { firstSeen: number }>();
  let seen = 0;
  for (const { index, result } of [...searches].sort((a, b) => a.index - b.index)) {
    for (const r of result.results) {
      const key = normalizeUrl(r.url);
      const existing = byUrl.get(key);
      if (existing) {
        if (!existing.queryIndexes.includes(index)) existing.queryIndexes.push(index);
        for (const h of r.highlights) if (!existing.highlights.includes(h)) existing.highlights.push(h);
      } else {
        byUrl.set(key, { ...r, highlights: [...r.highlights], queryIndexes: [index], requestId: result.requestId, firstSeen: seen++ });
      }
    }
  }
  return [...byUrl.values()]
    .sort((a, b) => b.queryIndexes.length - a.queryIndexes.length || a.firstSeen - b.firstSeen)
    .slice(0, maxSources)
    .map(({ firstSeen: _firstSeen, ...s }) => s);
}

/** 64-bit FNV-1a, hex. Stable across processes and replay; not for security. */
export function stableHash(value: unknown): string {
  const text = typeof value === "string" ? value : canonicalJson(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x0100019d) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function dedupeStrings(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
  return out;
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
