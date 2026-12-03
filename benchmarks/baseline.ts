/**
 * The "conventional" research job the benchmark compares against: a plain
 * async loop over the queries, no durable state. If the process dies, the
 * only way to finish is to run it again from the top.
 *
 *   tsx benchmarks/baseline.ts '["q0","q1"]'
 *
 * Prints one JSON line per event so the benchmark can follow it.
 * BASELINE_FAULT=crash-after-answer:<i> kills it right after query i is answered.
 */
import { createExaClient, integrationHeaders } from "../src/lib/exa-client";

const queries: string[] = JSON.parse(process.argv[2] ?? "[]");
const exa = createExaClient();
const fault = process.env.BASELINE_FAULT;
const out = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");

const results = [];
for (let i = 0; i < queries.length; i++) {
  out({ event: "send", i });
  const r = await exa.search(queries[i], { type: "auto", numResults: 5, contents: { highlights: true } }, { timeout: 20_000, headers: integrationHeaders() });
  out({ event: "done", i, requestId: r.requestId, cost: r.costDollars?.total });
  if (fault === `crash-after-answer:${i}`) process.kill(process.pid, "SIGKILL");
  results.push({ query: queries[i], urls: r.results.map((x) => x.url) });
}
out({ event: "finished", results: results.length });
