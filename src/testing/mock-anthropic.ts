/**
 * A fake Claude Messages API for tests: streams server-sent events the way
 * the real API does, so the official SDK's `stream().finalMessage()` path
 * runs unchanged. Point the SDK at it with `baseURL`.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export type MockClaudeBehavior =
  | { kind: "text"; text: string; model?: string; fallbackFrom?: string }
  | { kind: "refusal"; category?: string }
  | { kind: "status"; status: number; retryAfter?: string }
  | { kind: "hang" };

export interface MockClaudeRequest {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, any>;
  arrivedAt: number;
  clientClosedAt?: number;
}

export interface MockClaude {
  url: string;
  requests: MockClaudeRequest[];
  /** Called per request with its 1-based index; default answers with `defaultText`. */
  setBehavior(fn: (n: number, req: MockClaudeRequest) => MockClaudeBehavior): void;
  reset(): void;
  close(): Promise<void>;
}

export const MOCK_SUMMARY_TEXT =
  "Durable execution keeps an agent's progress when a worker crashes [1][2]. Activities are retried with backoff, while completed steps are replayed from history [1].\n\n" +
  "Sources disagree on how much the ledger matters for cost [3], and one claim cites a source that does not exist [42].";

export async function startMockClaude(): Promise<MockClaude> {
  const requests: MockClaudeRequest[] = [];
  const defaultBehavior = (): MockClaudeBehavior => ({ kind: "text", text: MOCK_SUMMARY_TEXT });
  let behavior: (n: number, req: MockClaudeRequest) => MockClaudeBehavior = defaultBehavior;

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const entry: MockClaudeRequest = { path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : {}, arrivedAt: Date.now() };
      requests.push(entry);
      res.on("close", () => {
        if (!res.writableFinished) entry.clientClosedAt = Date.now();
      });
      if (req.method !== "POST" || !entry.path.startsWith("/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "not found" } }));
        return;
      }
      const b = behavior(requests.length, entry);
      const requestId = `req_mock_${requests.length}`;
      if (b.kind === "hang") return;
      if (b.kind === "status") {
        const type = b.status === 401 ? "authentication_error" : b.status === 429 ? "rate_limit_error" : b.status === 529 ? "overloaded_error" : b.status >= 500 ? "api_error" : "invalid_request_error";
        res.writeHead(b.status, { "content-type": "application/json", "request-id": requestId, ...(b.retryAfter ? { "retry-after": b.retryAfter } : {}) });
        res.end(JSON.stringify({ type: "error", error: { type, message: `mock ${b.status}` }, request_id: requestId }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": requestId });
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const model = b.kind === "text" ? (b.model ?? entry.body.model) : entry.body.model;
      send("message_start", {
        type: "message_start",
        message: { id: `msg_mock_${requests.length}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2400, output_tokens: 1 } },
      });
      let index = 0;
      if (b.kind === "text") {
        if (b.fallbackFrom) {
          send("content_block_start", { type: "content_block_start", index, content_block: { type: "fallback", from: { model: b.fallbackFrom }, to: { model } } });
          send("content_block_stop", { type: "content_block_stop", index: index++ });
        }
        send("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
        for (const chunk of b.text.match(/[\s\S]{1,40}/g) ?? []) send("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: chunk } });
        send("content_block_stop", { type: "content_block_stop", index });
        send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 180 } });
      } else {
        send("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "refusal", stop_sequence: null, stop_details: { type: "refusal", category: b.category ?? null, explanation: "mock refusal" } },
          usage: { output_tokens: 0 },
        });
      }
      send("message_stop", { type: "message_stop" });
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setBehavior(fn) {
      behavior = fn;
    },
    reset() {
      requests.length = 0;
      behavior = defaultBehavior;
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
