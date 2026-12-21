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

test("LongMemEval separates evidence from labels, chat roles and judge input", async t => {
  const { seed, prompt, select } = await import("./support/long-memory.mjs");
  const { Store } = await import("../packages/persistence/dist/store.js");
  const { localAdmin } = await import("../packages/persistence/dist/access.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  const q = { question_type: "multi-session", question_id: "hidden", question: "Where?",
    answer: "gold", haystack_dates: ["2023/11/01 (Wed) 12:30"], haystack_sessions: [[
      { role: "assistant", content: "travel list", has_answer: true }, { role: "user", content: "travel date" }]] };
  const bot = seed(store, q);
  const chat = store.createConversation(bot, localAdmin.userId);
  const { run } = store.enqueue(bot, chat.id, q.question, "key", localAdmin);
  store.claim();
  const turns = store.previousTurns(run.id, { query: "travel" });
  assert.deepEqual(turns.map(t => [t.input, t.output]), [["travel date", ""], ["", "travel list"]]);
  assert.equal(turns[0].at, "2023-11-01T12:30:00.000Z");
  assert.doesNotMatch(JSON.stringify(turns), /gold|hidden|has_answer/);
  const abs = { ...q, question_id: "x_abs" };
  assert.equal(prompt([null,null,null,null,"{} {} {}"], abs, "{}"), "Where? gold {}");
  assert.equal(select([...Array(20).fill(q), abs], false).length, 13);
});
