import assert from "node:assert/strict";
import test from "node:test";
import { ToolResultPages, toolReply } from "../packages/execution/dist/tool-results.js";

function completedCall(content) {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    interruptId: "int-1",
    status: "complete",
    content,
  };
}

test("literal find jumps to a bounded page without altering sequential reads or result scope", async () => {
  const id = completedCall("").id;
  const key = "站点 A[3].* (v2) $5 +? \\path";
  const content = "İ💡".repeat(1200) + key + " North" + "x".repeat(2000) + key + " South";
  const reader = new ToolResultPages({
    tools: { completedResult: (run, result) => run === "a" && result === id ? content : undefined },
    hostExecutionRequest: () => ({ toolResultLimits: { inlineLimit: 1024, pageSize: 512 } }),
  });
  const read = async (offset, find, runId = "a") => {
    const reply = await reader.execute(undefined, { result_id: id, offset, find }, { runId, signal: AbortSignal.timeout(2000) });
    assert.ok(reply.content.length <= 1024);
    return JSON.parse(reply.content);
  };
  const first = await read(0, key.toLowerCase());
  assert.ok(first.text.includes(key + " North"));
  assert.equal(first.result_id, id);
  assert.ok(first.text.isWellFormed());
  assert.equal(content.slice(first.next_offset - first.text.length, first.next_offset), first.text);
  const second = await read(first.next_offset, key);
  assert.ok(second.text.includes(key + " South"));
  assert.equal(second.next_offset, null);
  assert.equal((await read(first.next_offset, "North")).status, "not_found");
  assert.equal((await read(0, ".*South")).status, "not_found");
  assert.equal((await read(0, key, "b")).error, "tool_result_unavailable");
  assert.equal((await read(0)).text, "İ💡".repeat(170) + "İ");
});

test("a hit fits the smallest host envelope even with escaped control characters", async () => {
  const key = "\u0001".repeat(80);
  const content = "\u0002".repeat(6000) + key + "\u0002".repeat(1000);
  const reader = new ToolResultPages({ tools: { completedResult: () => content },
    hostExecutionRequest: () => ({ toolResultLimits: { inlineLimit: 1024 } }) });
  const { content: reply } = await reader.execute(undefined, {
    result_id: completedCall("").id, offset: 0, find: key,
  }, { runId: "fixture", signal: AbortSignal.timeout(2000) });
  assert.ok(reply.length <= 1024);
  assert.ok(JSON.parse(reply).text.includes(key));
});

test("toolReply keeps 8192/3000 defaults and honors host toolResultLimits", () => {
  const medium = "a".repeat(12_000);
  const defaultPaged = JSON.parse(toolReply(completedCall(medium), true));
  assert.equal(defaultPaged.status, "partial");
  assert.equal(defaultPaged.text.length, 3_000);
  assert.equal(defaultPaged.next_offset, 3_000);

  const customInline = toolReply(completedCall(medium), true, { inlineLimit: 24_576, pageSize: 12_000 });
  assert.equal(customInline, medium);

  const huge = "b".repeat(30_000);
  const customPaged = JSON.parse(toolReply(completedCall(huge), true, { inlineLimit: 24_576, pageSize: 12_000 }));
  assert.equal(customPaged.status, "partial");
  assert.equal(customPaged.text.length, 12_000);
  assert.equal(customPaged.next_offset, 12_000);
});
