import assert from "node:assert/strict";
import test from "node:test";
import { english, chinese, topics, corrections, unrelated } from "./support/memory-cases.mjs";
import { eligibleStatements } from "../packages/persistence/dist/memory-eligibility.js";

test("the live memory corpus is distinct, grounded and eligible before model selection", () => {
  assert.deepEqual([english, chinese, topics, corrections, unrelated].map(rows => rows.length), [30, 20, 30, 20, 15]);
  const facts = new Set([...english, ...chinese]);
  assert.equal(facts.size, 50);
  for (const text of [...facts, ...corrections.flat()]) assert.deepEqual(eligibleStatements(text), [text]);
  const queries = new Set(unrelated);
  for (const [text, query] of topics) {
    assert.ok(facts.has(text));
    assert.notEqual(query, text);
    queries.add(query);
  }
  assert.equal(queries.size, 45);
  assert.equal(new Set(corrections.flat()).size, 40);
});

test("conflict review can outlive the two-second control timeout", async t => {
  const { WorkerRuntime } = await import("../packages/agent-core/dist/worker-runtime.js");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const runtime = new WorkerRuntime(new URL("http://localhost"), "fixture");
  t.mock.method(globalThis, "fetch", async (url, { signal, body }) => {
    assert.equal(url.pathname, "/internal/v1/review-memory");
    await sleep(2100, undefined, { signal });
    return Response.json({ protocol: 1, runId: JSON.parse(body).runId, kind: "skip" });
  });
  assert.deepEqual(await runtime.reviewMemory("I prefer tea.", ["I prefer coffee."]), { kind: "skip" });
});
