import test from "node:test";
import assert from "node:assert/strict";
import { eligibleStatements } from "../../packages/persistence/dist/memory-eligibility.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/memory-recall.js";

test("evidence preserves context and rejects sensitive or incomplete turns", () => {
  for (const text of ["以后请默认用中文回复。", "之前说错了，改用英文。", "我不吃香菜。", "我对花生过敏。",
    "以后都用 TypeScript。", "别再用表格了。", "Please always use SI units.", "We agreed to use ISO dates."]) {
    assert.deepEqual(eligibleStatements(text), [text]);
  }
  assert.deepEqual(eligibleStatements("Thanks. Metric units suit me best."), ["Thanks.", "Metric units suit me best."]);
  assert.deepEqual(eligibleStatements("我的默认单位是米。这次用英尺。"), ["我的默认单位是米。", "这次用英尺。"]);
  for (const text of ["I prefer sk-000000000000", "我喜欢 [HX-1]", "a\nb\nc\nd\ne\nf", "好".repeat(401)]) {
    assert.deepEqual(eligibleStatements(text), []);
  }
});

test("reject isolated Han character collisions while preserving pins and multi-character tags", async () => {
  const recall = new AgentCoreMemoryRecall({ rankMemory: async (_, docs) => docs.map((_, i) => i) });
  const entries = ["出行优先住连锁酒店。", "我不吃香菜。", "Use shorter replies", "Pinned"].map((text, i) =>
    ({ text, id: String(i), tags: i === 2 ? ["精炼"] : [], pinned: i === 3 }));
  assert.deepEqual(await recall.retrieveIds("行文精炼一点", entries), ["3", "2"]);
  assert.deepEqual(await recall.retrieveIds("帮我写一份采购邮件", entries), ["3"]);
  assert.deepEqual(await recall.retrieveIds("订连锁酒店", entries), ["3", "0"]);
});

test("the native index can match inflections without using English function words as evidence", async () => {
  const recall = new AgentCoreMemoryRecall({ rankMemory: async (query, docs) => {
    assert.equal(query.trim(), "invoice");
    assert.match(docs[0], /\binvoice\b/);
    return [0];
  } });
  const entries = [{ id: "1", tags: [], text: "My invoices use PDF" }];
  assert.deepEqual(await recall.retrieveIds("invoice", entries), ["1"]);
  assert.deepEqual(await recall.retrieveIds("for me", entries), []);
});

test("adjectival queries preserve identifiers and avoid unrelated noun endings", async () => {
  const requests = [];
  const recall = new AgentCoreMemoryRecall({ rankMemory: async (query, docs) => { requests.push([query, docs]); return []; } });
  const entries = [{ id: "1", tags: ["planet"], text: "Budgetary matters" }];
  await recall.retrieveIds("Dietary limits", entries);
  await recall.retrieveIds("planetary orbits", entries);
  await recall.retrieveIds("secretary", entries);
  await recall.retrieveIds("budgetary_v2", entries);
  assert.match(requests[0][0], /\bdiet\b/);
  assert.match(requests[0][1][0], /\bbudget\b/);
  assert.match(requests[1][0], /\bplanet\b/);
  assert.equal(requests[2][0], "secretary");
  assert.equal(requests[3][0], "budgetary_v2");
});

test("preference words alone cannot crowd out a more specific topic", async () => {
  const calls = [];
  const recall = new AgentCoreMemoryRecall({ rankMemory: async query => { calls.push(query); return []; } });
  const entries = [{ id: "1", tags: [], text: "My travel preference" }];
  await recall.retrieveIds("preferred audio format", entries);
  await recall.retrieveIds("my preferences", entries);
  assert.deepEqual(calls, ["preference audio format", "preference"]);
});

test("generic preference questions retain the query when only punctuation or auxiliaries remain", async () => {
  const calls = [];
  const recall = new AgentCoreMemoryRecall({ rankMemory: async query => { calls.push(query); return []; } });
  for (const question of ["What are my preferences?", "What do I prefer?", "What did I prefer?",
    "Tell me my preferences.", "Which preference do I have?", "Could you list my preferences please?",
    "What preferences did I set?", "What did I say about preferences?", "general preferences", "my personal preferences?"]) {
    await recall.retrieveIds(question, [{ id: "1", text: "Travel preferences", tags: [] }]);
  }
  assert.equal(calls.length, 10);
  for (const query of calls) assert.match(query, /\bprefer(?:ences?)?\b/i);
});

test("specific preference matches suppress generic-only hits but preserve pins and broad searches", async () => {
  const recall = new AgentCoreMemoryRecall({ rankMemory: async () => [0, 1] });
  const notes = [
    { id: "pin", text: "Pinned", tags: [], pinned: true },
    { id: "temperature", text: "I prefer Kelvin for temperature.", tags: [] },
    { id: "editor", text: "My preferred editor is Vim.", tags: ["IDE"] },
  ];
  assert.deepEqual(await recall.retrieveIds("preferred editor", notes), ["pin", "editor"]);
  assert.deepEqual(await recall.retrieveIds("preferred IDE", notes), ["pin", "editor"]);
  assert.deepEqual(await recall.retrieveIds("my preferences", notes), ["pin", "temperature", "editor"]);
  assert.deepEqual(await recall.retrieveIds("what do I prefer?", notes), ["pin", "temperature", "editor"]);
});
