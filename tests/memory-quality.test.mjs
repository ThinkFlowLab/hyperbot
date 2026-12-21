import test from "node:test";
import assert from "node:assert/strict";
import { eligibleStatements } from "../packages/persistence/dist/memory-eligibility.js";
import { AgentCoreMemoryRecall } from "../packages/agent-core/dist/memory-recall.js";

test("durable instructions reach extraction without retaining temporary exceptions", () => {
  for (const text of ["以后请默认用中文回复。", "之前说错了，改用英文。", "我不吃香菜。", "我对花生过敏。",
    "以后都用 TypeScript。", "别再用表格了。", "Please always use SI units.", "We agreed to use ISO dates."]) {
    assert.deepEqual(eligibleStatements(text), [text]);
  }
  for (const text of ["我喜欢中文，这次用英文。", "我喜欢什么？", "I prefer this for today only.",
    "I prefer sk-000000000000", "这次用英文。", "我喜欢 [HX-1]", "假如我喜欢红色。"]) {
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
