/**
 * A fake Exa API for tests, benchmarks and offline demos.
 *
 * It serves /search, /contents and /agent/runs with deterministic data, logs
 * every request (headers included, so tests can check attribution), and can
 * inject faults per request: slow answers, error statuses with Retry-After,
 * and requests that hang until the client gives up, so tests can tell whether
 * a cancelled request really closed its connection.
 *
 * In-process:   const mock = await startMockExa(); ...; await mock.close();
 * Standalone:   tsx src/testing/mock-exa.ts --port 18990 [--delay-ms 1500]
 */
import http from "node:http";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

export type Behavior =
  | { kind: "ok"; delayMs?: number }
  | { kind: "status"; status: number; delayMs?: number; retryAfter?: string; body?: unknown }
  | { kind: "hang" }
  /** Do the work (e.g. create the Agent run), then hang without answering: the client cannot know it succeeded. */
  | { kind: "succeed-then-hang" };

export interface MockRequest {
  n: number;
  method: string;
  path: string;
  body: any;
  headers: http.IncomingHttpHeaders;
  behavior: Behavior["kind"];
  arrivedAt: number;
  answeredAt?: number;
  status?: number;
  clientClosedAt?: number;
}

export interface MockAgentRun {
  id: string;
  status: "running" | "completed" | "cancelled" | "failed";
  request: Record<string, unknown>;
  createdAt: string;
  polls: number;
}

export interface MockOptions {
  port?: number;
  /** Default delay for successful answers. */
  delayMs?: number;
  costPerSearch?: number;
  costPerContentsUrl?: number;
  agentCost?: number;
  /** GETs of a run before it completes. */
  agentPollsToComplete?: number;
  /** Whether POST /agent/runs honours Idempotency-Key (the real API does). */
  agentIdempotency?: boolean;
  log?: (line: string) => void;
}

export type FaultFn = (req: { n: number; method: string; path: string; body: any; countForPath: number }) => Behavior | undefined;

export interface MockExa {
  url: string;
  /** Live settings; changes apply to the next request. `reset()` restores them. */
  config: Required<Pick<MockOptions, "delayMs" | "costPerSearch" | "costPerContentsUrl" | "agentCost" | "agentPollsToComplete" | "agentIdempotency">>;
  requests: MockRequest[];
  runs: Map<string, MockAgentRun>;
  /** Decide per request. Return undefined for the default (ok). */
  setFault(fn: FaultFn | undefined): void;
  /** Requests whose path starts with `prefix`. */
  calls(prefix: string): MockRequest[];
  reset(): void;
  close(): Promise<void>;
}

export async function startMockExa(options: MockOptions = {}): Promise<MockExa> {
  const requests: MockRequest[] = [];
  const runs = new Map<string, MockAgentRun>();
  const idempotency = new Map<string, string>();
  const perPath = new Map<string, number>();
  let fault: FaultFn | undefined;
  let counter = 0;
  const defaults = {
    delayMs: options.delayMs ?? 0,
    costPerSearch: options.costPerSearch ?? 0.005,
    costPerContentsUrl: options.costPerContentsUrl ?? 0.001,
    agentCost: options.agentCost ?? 0.012,
    agentPollsToComplete: options.agentPollsToComplete ?? 2,
    agentIdempotency: options.agentIdempotency ?? true,
  };
  const cfg = { ...defaults };
  const open = new Set<http.ServerResponse>();

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? safeJson(raw) : undefined;
    const path = (req.url ?? "/").split("?")[0];
    const key = `${req.method} ${path.replace(/agent_run_[a-z0-9]+/, ":id")}`;
    const countForPath = (perPath.get(key) ?? 0) + 1;
    perPath.set(key, countForPath);
    const n = ++counter;
    const behavior: Behavior = fault?.({ n, method: req.method ?? "GET", path, body, countForPath }) ?? { kind: "ok" };
    const rec: MockRequest = { n, method: req.method ?? "GET", path, body, headers: req.headers, behavior: behavior.kind, arrivedAt: Date.now() };
    requests.push(rec);
    options.log?.(`#${n} ${rec.method} ${path} -> ${behavior.kind}`);
    open.add(res);
    res.on("close", () => {
      open.delete(res);
      if (!res.writableFinished) rec.clientClosedAt = Date.now();
    });

    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      if (res.destroyed) return;
      rec.answeredAt = Date.now();
      rec.status = status;
      res.writeHead(status, { "content-type": "application/json", "x-request-id": `mock-${n}`, ...headers });
      res.end(JSON.stringify(payload));
    };

    if (behavior.kind === "hang") return;
    if (behavior.kind === "succeed-then-hang") {
      route(req.method ?? "GET", path, body, req.headers, n);
      return;
    }
    const delay = behavior.delayMs ?? cfg.delayMs;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (behavior.kind === "status") {
      send(
        behavior.status,
        behavior.body ?? { requestId: `mock-${n}`, error: `mock ${behavior.status}`, tag: behavior.status === 401 ? "INVALID_API_KEY" : undefined },
        behavior.retryAfter ? { "retry-after": behavior.retryAfter } : {},
      );
      return;
    }
    const [status, payload] = route(req.method ?? "GET", path, body, req.headers, n);
    send(status, payload);
  });

  function route(method: string, path: string, body: any, headers: http.IncomingHttpHeaders, n: number): [number, unknown] {
    if (method === "POST" && path === "/search") {
      // Filters change the results, as they do on the real API: the same query with another category is another search.
      const q = [body?.query, body?.category, body?.startPublishedDate?.slice(0, 10)].filter(Boolean).join(" ");
      const num = Math.min(Number(body?.numResults ?? 5), 10);
      return [200, { requestId: `mock-${n}`, resolvedSearchType: "neural", results: fakeResults(q, num), costDollars: { total: cfg.costPerSearch } }];
    }
    if (method === "POST" && path === "/contents") {
      const urls: string[] = body?.urls ?? body?.ids ?? [];
      return [
        200,
        {
          requestId: `mock-${n}`,
          results: urls.map((url) => ({ id: url, url, title: `Page ${url}`, text: `Full text of ${url}. `.repeat(20) })),
          statuses: urls.map((url) => ({ id: url, status: "success" })),
          costDollars: { total: round(cfg.costPerContentsUrl * urls.length) },
        },
      ];
    }
    if (method === "POST" && path === "/agent/runs") {
      const idemKey = headers["idempotency-key"] as string | undefined;
      if (cfg.agentIdempotency && idemKey && idempotency.has(idemKey)) return [200, view(runs.get(idempotency.get(idemKey)!)!)];
      const id = `agent_run_${(runs.size + 1).toString().padStart(4, "0")}${Math.random().toString(36).slice(2, 8)}`;
      const run: MockAgentRun = { id, status: "running", request: body ?? {}, createdAt: new Date().toISOString(), polls: 0 };
      runs.set(id, run);
      if (idemKey) idempotency.set(idemKey, id);
      return [200, view(run)];
    }
    if (method === "GET" && path === "/agent/runs") {
      return [200, { object: "list", data: [...runs.values()].reverse().map(view), hasMore: false, nextCursor: null }];
    }
    const m = /^\/agent\/runs\/(agent_run_[a-z0-9]+)(\/cancel)?$/.exec(path);
    if (m) {
      const run = runs.get(m[1]);
      if (!run) return [404, { requestId: `mock-${n}`, error: "run not found" }];
      if (m[2] && method === "POST") {
        if (run.status !== "running") return [409, { requestId: `mock-${n}`, error: `run is already ${run.status}` }];
        run.status = "cancelled";
        return [200, view(run)];
      }
      if (method === "GET") {
        if (run.status === "running" && ++run.polls >= cfg.agentPollsToComplete) run.status = "completed";
        return [200, view(run)];
      }
    }
    return [404, { requestId: `mock-${n}`, error: `no route ${method} ${path}` }];
  }

  function view(run: MockAgentRun) {
    const done = run.status === "completed";
    return {
      id: run.id,
      object: "agent_run",
      status: run.status,
      stopReason: done ? "schema_satisfied" : run.status === "cancelled" ? "cancelled" : null,
      createdAt: run.createdAt,
      request: run.request,
      output: done
        ? { text: `Answer to: ${run.request.query}`, structured: null, grounding: [{ field: "text", citations: [{ url: "https://example.com/agent-source", title: "Agent source" }] }] }
        : { text: "", structured: null, grounding: [] },
      costDollars: { total: done || run.status === "cancelled" ? cfg.agentCost : 0 },
      usage: { searches: 3 },
      error: null,
    };
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    config: cfg,
    requests,
    runs,
    setFault: (fn) => (fault = fn),
    calls: (prefix) => requests.filter((r) => `${r.method} ${r.path}`.startsWith(prefix) || r.path.startsWith(prefix)),
    reset: () => {
      requests.length = 0;
      perPath.clear();
      runs.clear();
      idempotency.clear();
      fault = undefined;
      Object.assign(cfg, defaults);
    },
    close: async () => {
      for (const r of open) r.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Deterministic results; neighbouring queries share some URLs so deduplication has work to do. */
export function fakeResults(query: string, num: number) {
  const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
  return Array.from({ length: num }, (_, i) => {
    const shared = i < 2;
    const url = shared ? `https://example.com/shared-${i}` : `https://example.com/${slug}/${i}`;
    return {
      id: url,
      url,
      title: shared ? `Shared source ${i}` : `${query} — result ${i}`,
      publishedDate: "2026-11-01T00:00:00.000Z",
      author: null,
      highlights: [`Highlight ${i} for "${query}".`],
    };
  });
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function round(n: number) {
  return Math.round(n * 1e6) / 1e6;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const mock = await startMockExa({
    port: Number(arg("port") ?? 18990),
    delayMs: Number(arg("delay-ms") ?? 0),
    log: (l) => console.error(`${new Date().toISOString().slice(11, 23)} mock: ${l}`),
  });
  console.error(`mock Exa API listening on ${mock.url}`);
}
