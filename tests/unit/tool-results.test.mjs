import assert from "node:assert/strict";
import test from "node:test";
import { toolReply, ToolResultPages } from "../../packages/execution/dist/tool-results.js";
import { parseHostWait } from "../../packages/execution/dist/host-execution.js";
import { reportedFailure } from "../../packages/persistence/dist/tool-store.js";

test("checkpoint failures require an explicit top-level operation signal", () => {
  for (const data of [{ isError: true }, { ok: false }, { status: "denied" }, { status: "error" },
    { status: "output_unavailable", exitCode: 0 }, { status: "output_too_large" }, { exitCode: -9 }]) {
    assert.equal(reportedFailure("  " + JSON.stringify(data)), true);
  }
  for (const text of [null, "", '{"status":"error"', '["error"]', "error", '{"exitCode":"1"}',
    '{"ok":"false"}', '{"isError":1}', '{"child":{"ok":false}}', '{"status":"completed","exitCode":0}']) {
    assert.equal(reportedFailure(text), false);
  }
});

test("host requests can explicitly select the new default or the retained result limit", () => {
  const child = inlineLimit => parseHostWait({ kind: "child", request: {
    version: 1, externalId: "inline-test", input: "Read a report", context: { revision: "v1", history: [] },
    toolResultLimits: { inlineLimit },
  } });
  for (const limit of [8192, 48_000, 128_000]) {
    assert.equal(child(limit).request.toolResultLimits.inlineLimit, limit);
  }
  assert.throws(() => child(128_001), /Invalid host tool wait request/);
});

function completedCall(content, extra = {}) {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    interruptId: "int-1",
    status: "complete",
    content,
    ...extra,
  };
}

test("inline results require both a current receipt and the latest checkpoint reference", async t => {
  const call = completedCall("detail".repeat(80));
  let current = call, checkpoint;
  const pages = new ToolResultPages({
    tools: { completedCall: () => current, completedResult: () => undefined },
    latestContinuationCheckpoint: () => checkpoint,
  });
  const read = async () => JSON.parse((await pages.execute(undefined,
    { result_id: call.id, offset: 0 }, { runId: "r", signal: t.signal })).content);
  assert.equal((await read()).error, "tool_result_unavailable");
  for (const receipt of [{ ok: true }, { ok: false, resultId: call.id }, { ok: true, resultId: "other" }]) {
    checkpoint = { completedTools: [receipt] };
    assert.equal((await read()).error, "tool_result_unavailable");
  }
  checkpoint = { completedTools: [{ ok: true, resultId: call.id }] };
  assert.deepEqual(await read(), { result_id: call.id, next_offset: null, text: call.content });
  current = undefined;
  assert.equal((await read()).error, "tool_result_unavailable");
});

test("continued inline receipts retain a visible cursor and honor narrower reader limits", async t => {
  const call = completedCall("x".repeat(11999) + "🌿" + "y".repeat(3000));
  let limits;
  const pages = new ToolResultPages({
    tools: { completedCall: () => call },
    latestContinuationCheckpoint: () => ({ completedTools: [{ ok: true, resultId: call.id }] }),
    hostExecutionRequest: () => ({ toolResultLimits: limits }),
  });
  const read = async (offset, find) => (await pages.execute(undefined,
    { result_id: call.id, offset, find }, { runId: "r", signal: t.signal })).content;
  const raw = await read(0);
  assert.ok(raw.slice(0, 280).includes('"next_offset":11999'));
  const first = JSON.parse(raw);
  const last = JSON.parse(await read(first.next_offset));
  assert.equal(first.text + last.text, call.content);
  assert.equal(last.next_offset, null);
  assert.equal(JSON.parse(await read(0, "x")).text.length, 3000);
  limits = { pageSize: 1024 };
  assert.equal(JSON.parse(await read(0)).text.length, 1024);
});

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

test("toolReply delivers up to 48,000 characters inline for all tools and honors host limits", async () => {
  const full = "x".repeat(48_000);
  for (const extra of [{ name: "computer_use" }, { name: "read_skill" }, { name: "fetch_webpage" }, { hostWait: true }]) {
    const call = completedCall(full, extra);
    assert.equal(toolReply(call, false), full);
    assert.equal(toolReply(call, true), full);
    assert.equal(JSON.parse(toolReply(call, true, { inlineLimit: 8192 })).status, "partial");
  }
  const medium = "a".repeat(12_000);
  const defaultPaged = JSON.parse(toolReply(completedCall(full + "x"), true));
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

  // Native read_skill honors skillInlineLimit independently of inlineLimit and fetch_webpage.
  const skillLimits = { inlineLimit: 24_576, hostInlineLimit: 57_344, skillInlineLimit: 49_152, pageSize: 12_000 };
  const largeSkill = "s".repeat(32_000);
  assert.equal(toolReply(completedCall(largeSkill, { name: "read_skill" }), true, skillLimits), largeSkill);
  assert.equal(JSON.parse(toolReply(completedCall(largeSkill, { name: "fetch_webpage" }), true, skillLimits)).status, "partial");
  // A host tool named read_skill follows hostInlineLimit (falling back to inlineLimit), not skillInlineLimit.
  assert.equal(JSON.parse(toolReply(completedCall(largeSkill, { name: "read_skill", hostWait: true }), true,
    { inlineLimit: 24_576, skillInlineLimit: 49_152, pageSize: 12_000 })).status, "partial");
  assert.equal(toolReply(completedCall("s".repeat(52_000), { name: "read_skill", hostWait: true }), true, skillLimits),
    "s".repeat(52_000));
  // A read_skill result exceeding skillInlineLimit pages within inlineLimit so continuations never re-page.
  const oversizedSkill = "k".repeat(52_000);
  const skillCallId = "00000000-0000-0000-0000-000000000003";
  const skillFirst = JSON.parse(toolReply(completedCall(oversizedSkill, { id: skillCallId, name: "read_skill" }), true, skillLimits));
  assert.equal(skillFirst.status, "partial");
  assert.equal(skillFirst.next_offset, 12_000);
  assert.ok(JSON.stringify(skillFirst).length <= skillLimits.inlineLimit);
  const skillPages = new ToolResultPages({
    hostExecutionRequest: () => ({ toolResultLimits: skillLimits }),
    tools: {
      completedResult: () => oversizedSkill,
      completedCall: () => ({ content: oversizedSkill, name: "read_skill" }),
    },
  });
  const skillSecond = await skillPages.execute(undefined, { result_id: skillCallId, offset: skillFirst.next_offset },
    { runId: "r", signal: AbortSignal.timeout(3_000) });
  const skillSecondPage = JSON.parse(skillSecond.content);
  assert.equal(skillSecondPage.next_offset, 24_000);
  assert.ok(skillSecond.content.length <= skillLimits.inlineLimit);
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

test("paged local command and patch verification replies expose diagnostics without changing offsets", async () => {
  const stdout = "first line\n" + "🌱\\\n".repeat(10000) + "stdout summary";
  const stderr = "\u0001".repeat(5000) + "final error";
  const content = JSON.stringify({ exitCode: 1, stdout, stderr, other: "not part of the preview" });
  for (const name of ["local_bash", "local_apply_patch"]) {
    const call = completedCall(content, { name });
    const reply = toolReply(call, true);
    const first = JSON.parse(reply);
    assert.equal(first.status, "partial");
    assert.ok(first.stdout_tail.endsWith("stdout summary"));
    assert.ok(first.stderr_tail.endsWith("final error"));
    assert.ok(first.stdout_tail.isWellFormed());
    assert.equal(first.text, content.slice(0, first.next_offset));
    assert.equal(first.result_id, call.id);
    assert.ok(!reply.includes("not part of the preview"));
    const reader = new ToolResultPages({ tools: { completedResult: () => content } });
    let text = first.text;
    let offset = first.next_offset;
    while (offset !== null) {
      const next = JSON.parse((await reader.execute(undefined, { result_id: call.id, offset },
        { runId: "run", signal: AbortSignal.timeout(2000) })).content);
      assert.equal(next.stderr_tail, undefined);
      text += next.text;
      offset = next.next_offset;
    }
    assert.equal(text, content);
    const small = toolReply(call, true, { inlineLimit: 1024 });
    assert.ok(small.length <= 1024 && JSON.parse(small).next_offset > 0);
    const noPager = toolReply(call, false, { inlineLimit: 1024 });
    assert.ok(noPager.length <= 1024 && noPager.includes("final error") && noPager.includes("stdout summary"));
    assert.equal(JSON.parse(toolReply({ ...call, hostWait: true }, true)).stderr_tail, undefined);
  }
  assert.equal(JSON.parse(toolReply(completedCall(content, { name: "read_skill" }), true)).stderr_tail, undefined);
});
