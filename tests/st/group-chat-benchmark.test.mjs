import assert from "node:assert/strict";
import test from "node:test";
import { answer, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { bank, benchmark, scoreDelivery } from "../support/group-chat.mjs";

test("group scoring checks both public replies, their runs and sequential order", () => {
  const ids = ["a", "b"];
  const runs = ids.map(botId => ({ botId, id: "run-" + botId }));
  for (const task of bank) {
    const replies = runs.map(({ botId, id }, i) => ({
      authorKind: "bot", authorId: botId, runId: id, text: task.expected[i],
    }));
    const score = messages => scoreDelivery(task, ids, runs, messages);
    assert(score(replies));
    assert(scoreDelivery(task, ids, runs.toReversed(), replies));
    assert.equal(score(replies.toReversed()), task.kind === "parallel");
    assert(!score(replies.slice(1)));
    assert(!score([...replies, replies[0]]));
    for (const field of ["text", "runId", "authorId"]) {
      assert(!score([{ ...replies[0], [field]: replies[1][field] }, replies[1]]));
    }
  }
});

test("group benchmark scores delivered SDK messages with a loopback model", { timeout: 120_000 }, async t => {
  const { client } = await nativeProduct(t, body => {
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    if (system.startsWith("Write a brief opening line")) return answer("");
    const identity = system.match(/Your group identity: (\{[^\n]+\})/);
    if (!identity) return answer("");
    const [id, speaker] = JSON.parse(identity[1]).name.split("-");
    const task = bank.find(row => row.id === id);
    if (speaker === "second" && task.kind === "sequential") {
      const visible = body.messages.some(m => m.role === "user" && m.content.includes(task.expected[0]));
      if (!visible) return answer("missing");
    }
    return answer(task.expected[Number(speaker === "second")]);
  });
  const report = await benchmark(client, "fixture");
  assert.equal(report.total, report.mode === "sample" ? 4 : 8);
  assert.equal(report.passed, report.total, JSON.stringify(report.cases));
  assert.equal(report.turns, report.total * 2);
  assert(report.calls >= report.turns);
});
