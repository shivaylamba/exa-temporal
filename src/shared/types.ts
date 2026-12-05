/**
 * Types shared by workflows, activities and clients.
 *
 * This file is imported by workflow code, so it must stay free of Node APIs
 * and of anything that does I/O.
 */

export const TASK_QUEUE_DEFAULT = "exa-research";

/** Failure `type`s the activities throw. Workflows and retry policies match on these strings. */
export const ExaFailureType = {
  /** 401/403: the key is missing, wrong or not allowed. Never retried. */
  Auth: "ExaAuthError",
  /** 400/404/422: the request itself is wrong. Never retried. */
  InvalidRequest: "ExaInvalidRequest",
  /** 402: out of credits. Never retried. */
  Payment: "ExaPaymentRequired",
  /** 429. Retried after Retry-After when the server sends one. */
  RateLimited: "ExaRateLimited",
  /** 5xx. Retried with backoff. */
  Server: "ExaServerError",
  /** The SDK's per-request timeout fired. Retried. */
  Timeout: "ExaTimeout",
  /** DNS, TLS, connection reset. Retried. */
  Network: "ExaNetworkError",
  /**
   * A create call may or may not have reached Exa and nothing could reconcile
   * it. Never retried: retrying could start (and bill) a second run.
   */
  AmbiguousOperation: "ExaAmbiguousOperation",
  /** An Agent run ended `failed`. */
  AgentRunFailed: "ExaAgentRunFailed",
  /** Anything else. Retried, within the policy's attempt limit. */
  Unknown: "ExaUnknownError",
} as const;
export type ExaFailureType = (typeof ExaFailureType)[keyof typeof ExaFailureType];

export const NON_RETRYABLE_FAILURE_TYPES: string[] = [
  ExaFailureType.Auth,
  ExaFailureType.InvalidRequest,
  ExaFailureType.Payment,
  ExaFailureType.AmbiguousOperation,
  ExaFailureType.AgentRunFailed,
];

/** Details attached to every failure an Exa activity throws (`ApplicationFailure.details[0]`). */
export interface ExaFailureDetails {
  category: string;
  statusCode?: number;
  requestId?: string;
  tag?: string;
  retryAfterMs?: number;
  operation: string;
}

export interface ResearchLimits {
  /** Searches to plan. Default 3, max 10. */
  maxQueries?: number;
  /** Distinct sources kept after deduplication. Default 8, max 25. */
  maxSources?: number;
  /** Results requested per search. Default 5, max 25. */
  resultsPerQuery?: number;
  /** Stop starting new Exa calls once known + reserved cost would pass this. Default $0.10. */
  maxCostDollars?: number;
  /** Cost reserved for each search before its response reports the real cost. Default $0.01. */
  estimatedSearchCostDollars?: number;
  /** Cost reserved for the contents call, per URL. Default $0.002. */
  estimatedContentsCostPerUrlDollars?: number;
  /**
   * Wall-clock budget for the search and contents stages. When it runs out the
   * in-flight calls are cancelled and the report is written from what was
   * gathered. Default 300 s.
   */
  maxDurationSeconds?: number;
  /** Exa calls in flight at once, per workflow. Default 3. */
  maxConcurrent?: number;
  /** Fetch page text for the selected sources (one `/contents` call). Default true. */
  fetchContents?: boolean;
  /** Characters of page text kept per source. Default 4000. */
  maxCharactersPerSource?: number;
}

export interface ResearchInput {
  question: string;
  /** Use these queries instead of the built-in planner. */
  queries?: string[];
  limits?: ResearchLimits;
  /** Activity timeouts and retries. Mostly for tests and demos. */
  tuning?: ActivityTuning;
  /** Ask the worker for a Claude-written summary when it has Anthropic credentials. Default true. */
  summary?: boolean;
}

export interface ActivityTuning {
  searchStartToCloseSeconds?: number;
  heartbeatSeconds?: number;
  initialRetrySeconds?: number;
  maxAttempts?: number;
  /** Per-request timeout given to exa-js, in ms. */
  requestTimeoutMs?: number;
}

export interface SourceRef {
  url: string;
  title: string | null;
  publishedDate?: string | null;
  author?: string | null;
  highlights: string[];
  /** Queries (by index) that returned this URL. */
  queryIndexes: number[];
  /** Exa request that first returned it. */
  requestId?: string;
}

export interface CostReport {
  /** Sum of `costDollars.total` Exa reported on responses. */
  reportedDollars: number;
  /** Requests that were sent but never answered (worker died, cancelled, timed out). Exa may have billed them. */
  unknownCostRequests: number;
}

/** Exa search parameters a planned search may set. The activity fixes the rest (`type: "auto"`, highlights). */
export interface SearchFilters {
  /** What the search is for, beyond the query: Exa uses it to rank and exclude results. */
  objective?: string;
  /** ISO 8601. Only results published on or after this time. */
  startPublishedDate?: string;
  category?: "news" | "publication" | "personal site" | "company" | "financial report" | "people";
  includeDomains?: string[];
  excludeDomains?: string[];
}

export interface SearchActivityInput {
  /** Stable key for this step within the workflow, e.g. `search:0`. */
  stepKey: string;
  query: string;
  numResults: number;
  filters?: SearchFilters;
  requestTimeoutMs?: number;
}

/** One search the planner chose: the query, the Exa parameters, and a short description for reports. */
export interface PlannedSearch {
  query: string;
  /** e.g. "news", "published since 2025-12-05"; empty for the plain search. */
  angle: string;
  filters: SearchFilters;
}

export interface SearchActivityResult {
  query: string;
  requestId?: string;
  costDollars?: number;
  resolvedSearchType?: string;
  results: Array<Omit<SourceRef, "queryIndexes" | "requestId">>;
  /** True when the result came from the operation ledger instead of a new request. */
  fromLedger: boolean;
  /** Earlier attempts of this step that sent a request and never recorded an answer. */
  interruptedAttempts: number;
}

export interface ContentsActivityInput {
  stepKey: string;
  urls: string[];
  maxCharacters: number;
  requestTimeoutMs?: number;
}

export interface ContentsActivityResult {
  requestId?: string;
  costDollars?: number;
  /** URLs whose text was stored in the evidence store. The text itself stays out of workflow history. */
  stored: Array<{ url: string; characters: number }>;
  failed: Array<{ url: string; error: string }>;
  fromLedger: boolean;
  interruptedAttempts: number;
}

export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped_budget" | "cancelled";

export interface StepProgress {
  key: string;
  kind: "search" | "contents" | "report";
  label: string;
  status: StepStatus;
  requestId?: string;
  costDollars?: number;
  fromLedger?: boolean;
  error?: string;
}

export type ResearchStatus =
  | "completed"
  | "completed_partial"
  | "budget_exhausted"
  | "deadline_exceeded"
  | "cancelled";

export interface ResearchProgress {
  stage: "validating" | "searching" | "fetching_contents" | "persisting" | "summarizing" | "reporting" | "done" | "cancelled" | "failed";
  question: string;
  steps: StepProgress[];
  sourcesFound: number;
  cost: CostReport;
  reservedDollars: number;
  budgetDollars: number;
  notes: string[];
}

export interface ResearchResult {
  status: ResearchStatus;
  question: string;
  /** One entry per search sent: the query, then the angle after " · " (e.g. "news"). */
  queries: string[];
  sources: SourceRef[];
  reportPath: string;
  reportMarkdown: string;
  cost: CostReport;
  steps: StepProgress[];
  notes: string[];
  /** Present when the worker tried a Claude-written summary. */
  summary?: SummaryResult;
}

/** Result of the optional Claude summary step. The text cites sources as [n], matching the report's numbering. */
export interface SummaryResult {
  status: "written" | "skipped";
  /** Why it was skipped. */
  reason?: string;
  markdown?: string;
  /** Model requested, and the model that served the answer (differs after a server-side fallback). */
  model?: string;
  servedBy?: string;
  requestId?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** List-price estimate; not part of the Exa cost report. */
  estimatedDollars?: number;
  cited?: number[];
  /** Citations Claude made to sources that do not exist; removed from the text. */
  removedCitations?: number[];
  uncitedParagraphs?: number;
  truncated?: boolean;
  fromLedger?: boolean;
}

/** Failure types of the optional Claude summary step. */
export const ClaudeFailureType = {
  NotConfigured: "ClaudeNotConfigured",
  Auth: "ClaudeAuthError",
  InvalidRequest: "ClaudeInvalidRequest",
  Refusal: "ClaudeRefusal",
  RateLimited: "ClaudeRateLimited",
  Server: "ClaudeServerError",
  Timeout: "ClaudeTimeout",
  Network: "ClaudeNetworkError",
  Uncited: "ClaudeUncitedSummary",
  Unknown: "ClaudeUnknownError",
} as const;

export const NON_RETRYABLE_CLAUDE_TYPES: string[] = [
  ClaudeFailureType.NotConfigured,
  ClaudeFailureType.Auth,
  ClaudeFailureType.InvalidRequest,
  ClaudeFailureType.Refusal,
  ClaudeFailureType.Uncited,
];

// ---- Agent runs -----------------------------------------------------------------

export type AgentEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "auto" | "ultra" | "max";

export interface AgentResearchInput {
  question: string;
  effort?: AgentEffort;
  /** Exa enforces this server-side. Exa requires >= 1. */
  maxCostDollars?: number;
  outputSchema?: Record<string, unknown>;
  systemPrompt?: string;
  /** How often to poll the run, in seconds. Default 5. */
  pollSeconds?: number;
  /** Give up waiting (and cancel the run) after this long. Default 3600. */
  maxWaitSeconds?: number;
  tuning?: ActivityTuning;
}

export interface StartAgentRunInput {
  stepKey: string;
  /** Per-request timeout for the create call, in ms. Default 30000. */
  requestTimeoutMs?: number;
  params: {
    query: string;
    effort?: AgentEffort;
    budget?: { maxCostDollars?: number };
    outputSchema?: Record<string, unknown>;
    systemPrompt?: string;
  };
}

export interface StartAgentRunResult {
  runId: string;
  status: string;
  /** How the run ID was obtained. */
  via: "created" | "ledger" | "idempotency-key" | "reconciled-by-metadata";
  idempotencyKey: string;
}

export interface AgentRunSnapshot {
  runId: string;
  status: string;
  stopReason?: string | null;
  text?: string | null;
  structured?: unknown;
  citations: Array<{ url: string; title?: string | null }>;
  costDollars?: number;
  usage?: Record<string, unknown>;
  error?: string;
}

export interface AgentResearchProgress {
  stage: "starting" | "running" | "cancelling" | "done" | "cancelled" | "failed";
  runId?: string;
  via?: StartAgentRunResult["via"];
  lastStatus?: string;
  polls: number;
}
