import assert from "node:assert/strict";
import test from "node:test";
import { toolReply, ToolResultPages } from "../packages/execution/dist/tool-results.js";

function completedCall(content, extra = {}) {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    interruptId: "int-1",
    status: "complete",
    content,
    ...extra,
  };
}

test("toolReply keeps 8192/3000 defaults and honors host toolResultLimits", async () => {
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

  const hostBounded = "h".repeat(48_000);
  const hostLimits = { inlineLimit: 24_576, hostInlineLimit: 57_344, pageSize: 12_000 };
  // Native tool still pages at inlineLimit, while hostWait tool stays inline up to hostInlineLimit.
  const nativePaged = JSON.parse(toolReply(completedCall(hostBounded), true, hostLimits));
  assert.equal(nativePaged.status, "partial");
  assert.equal(toolReply(completedCall(hostBounded, { hostWait: true }), true, hostLimits), hostBounded);

  // A host tool exceeding hostInlineLimit pages within inlineLimit so continuations never re-page.
  const oversizedHost = "x".repeat(60_000);
  const callId = "00000000-0000-0000-0000-000000000002";
  const firstPage = JSON.parse(toolReply(completedCall(oversizedHost, { id: callId, hostWait: true }), true, hostLimits));
  assert.equal(firstPage.status, "partial");
  assert.equal(firstPage.next_offset, 12_000);
  const pages = new ToolResultPages({
    hostExecutionRequest: () => ({ toolResultLimits: hostLimits }),
    tools: {
      completedResult: () => oversizedHost,
      completedCall: () => ({ content: oversizedHost, hostWait: true }),
    },
  });
  const second = await pages.execute(undefined, { result_id: callId, offset: firstPage.next_offset },
    { runId: "r", signal: AbortSignal.timeout(3_000) });
  const secondPage = JSON.parse(second.content);
  assert.equal(secondPage.next_offset, 24_000);
  assert.ok(second.content.length <= hostLimits.inlineLimit);
});

test("only complete top-level read hints survive paging within the encoded limit", () => {
  const text = "\u0001📕".repeat(1600);
  const limits = { inlineLimit: 1024, pageSize: 3000 };
  const page = (content, effect = "read") => {
    const reply = toolReply({ ...completedCall(content), effect }, true, limits);
    assert.ok(reply.length <= limits.inlineLimit);
    const result = JSON.parse(reply);
    assert.equal(result.text, content.slice(0, result.next_offset));
    return result;
  };
  const data = JSON.stringify({ text, noNewEvidence: true });
  assert.equal(page(data).noNewEvidence, true);
  assert.equal(page(data, "write").noNewEvidence, undefined);
  for (const other of [data.slice(0, -1), JSON.stringify({ untrustedPage: JSON.parse(data) }),
    JSON.stringify({ text, noNewEvidence: "true" }), "Artifact ID: broken\n" + data]) {
    assert.equal(page(other).noNewEvidence, undefined);
  }
});
