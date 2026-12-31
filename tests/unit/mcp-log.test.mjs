import test from "node:test";
import assert from "node:assert/strict";
import { McpLog } from "../../packages/mcp/dist/log.js";

test("MCP diagnostics use completion cursors, scope isolation and bounded shapes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const calls = new McpLog(2);
  const scope = { botId: "bot", userId: "alice", appId: "app", runId: "one" };
  const measure = invoke => calls.measure(scope, "work", "mcp_work_fetch", { token: "secret-value" }, invoke);
  const read = after => calls.read("alice", "app", after, () => true);
  const gate = Promise.withResolvers();
  const slow = measure(() => gate.promise);
  t.mock.timers.tick(100);
  await measure(async () => ({ status: "failed", errorCode: "secret-code", content: "secret-result" }));
  const first = read(0).entries[0];
  assert.deepEqual([first.id, first.argKeys, first.status, first.resultBytes], [1, ["token"], "tool-error", 13]);
  gate.resolve({ status: "completed", content: "secret-response" });
  await slow;
  assert.deepEqual(read(first.id).entries.map(e => [e.id, e.status]), [[2, "ok"]]);
  assert.deepEqual([read(0).oldestAt, read(0).newestAt], [1000, 1100]);
  assert.doesNotMatch(JSON.stringify(read(0)), /secret/);
  assert.equal(calls.read("bob", "app", 0, () => true).entries.length, 0);
  assert.equal(calls.read("alice", null, 0, () => true).entries.length, 0);
  assert.equal(calls.read("alice", "app", 0, () => false).entries.length, 0);
  await assert.rejects(measure(async () => { throw new Error("secret-transport"); }));
  assert.deepEqual(read(0).entries.map(e => e.id), [2, 3]);
  assert.doesNotMatch(JSON.stringify(calls), /secret/);
  assert.equal(new McpLog().read("alice", "app", 0, () => true).oldestAt, null);
});
