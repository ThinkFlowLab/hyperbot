import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { assistantDelta, assistantPhase, harnessPreview, nativeTurnDeadline } from "../../packages/execution/dist/harness-stream.js";
import { harnessHost, installClis } from "../support/local-harness.mjs";
import { installStream } from "../support/harness-stream.mjs";
import { rgbPng } from "../support/png.mjs";

// Node 24's MockTimers implements refresh() as a no-op. Reschedule on the
// same mock clock so we can exercise the full thirty-minute idle interval.
function turnClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    let timer = schedule(fn, delay);
    const handle = timer;
    handle.refresh = () => {
      clearTimeout(timer);
      timer = schedule(fn, delay);
      return handle;
    };
    return handle;
  });
  return ms => t.mock.timers.tick(ms);
}

test("tool activity extends native turns, but retries cannot hide a 30-minute stall", async t => {
  const tick = turnClock(t);
  const tool = Promise.withResolvers();
  const phases = [];
  const turn = nativeTurnDeadline(phase => phases.push(phase), { definitions: [], call: () => tool.promise });
  t.after(() => turn.close());
  tick(29 * 60_000);
  const pending = turn.tools.call("local_bash", {}, new AbortController().signal);
  tick(29 * 60_000);
  assert.equal(turn.signal.aborted, false);
  tool.resolve({ ok: true, content: "done" });
  assert.equal((await pending).content, "done");
  tick(29 * 60_000);
  assert.equal(turn.signal.aborted, false);
  turn.activity("retrying");
  assert.deepEqual(phases, ["retrying"]);
  tick(60_000);
  assert.equal(turn.signal.reason.code, "local_harness_timeout");
});

test("native turns with ongoing progress have no wall-clock cutoff", t => {
  const tick = turnClock(t);
  const turn = nativeTurnDeadline();
  t.after(() => turn.close());
  for (let i = 0; i < 120; i++) {
    tick(60_000);
    turn.activity("thinking");
  }
  tick(30 * 60_000 - 1);
  assert.equal(turn.signal.aborted, false);
  tick(1);
  assert.equal(turn.signal.reason.code, "local_harness_timeout");
});

async function setup(t, cli) {
  const { dir, start } = await harnessHost(t);
  await installStream(dir, cli);
  const { client: c } = await start();
  const bot = await c.createBot("Stream", "", { harnessId: cli });
  return { c, bot, dir, release: () => writeFile(join(dir, "release"), "") };
}

async function first(c, run) {
  for await (const e of c.events(run.id, 0, AbortSignal.timeout(15000))) {
    if (e.type !== "run.output_changed") continue;
    assert.deepEqual(e.change, { revision: 1, delta: "早上好" });
    const snapshot = await c.getRun(run.id);
    assert.equal(snapshot.state, "running");
    assert.equal(snapshot.output, null);
    assert.equal(snapshot.outputPreview, "早上好");
    return e.id;
  }
  assert.fail("CLI finished before the first delta");
}

test("Codex streams only the current answer to the room, replays from a cursor and commits once", async t => {
  const { c, bot, dir, release } = await setup(t, "codex");
  const group = await c.createGroup("Stream");
  await c.addGroupMember(group.id, "bot", bot.id);
  const send = async () => (await c.postGroupMessage(group.id, { input: "Hi", mentionedBotIds: [bot.id] }, randomUUID())).runs[0];
  const run = await send();
  const cursor = await first(c, run);
  assert.equal((await c.groupChat(group.id)).runs[0].run.outputPreview, "早上好");
  const live = await c.runTrajectory(run.id);
  assert.equal(live.activeStep.category, "writing");
  assert.equal(live.modelCalls, 0);
  assert.equal(live.spans.filter(s => s.category === "thinking").length, 1);
  assert.doesNotMatch(JSON.stringify(live), /hidden|command|wrong/);
  await release();
  const events = await Array.fromAsync(c.events(run.id, cursor, AbortSignal.timeout(12000)));
  assert.deepEqual(events.filter(e => e.type === "run.output_changed").map(e => e.change.delta), [" 🌲", null]);
  assert.equal((await c.getRun(run.id)).output, "早上好 🌲");
  const execution = await Array.fromAsync(c.executionEvents(run.id));
  assert.doesNotMatch(JSON.stringify(execution), /hidden|command|wrong|早上好/);
  assert.equal((await c.runTrajectory(run.id)).activeStep, null);
  assert.deepEqual((await c.listGroupMessages(group.id)).filter(m => m.authorKind === "bot").map(m => m.text), ["早上好 🌲"]);
  assert.equal((await c.waitForRun((await send()).id)).state, "succeeded");
  assert.match(await readFile(join(dir, "starts"), "utf8"), /^\d+\n$/);
});

for (const action of ["cancel", "revoke", "interrupt"]) {
  test("private Claude preview stops on " + action + " without publishing the remaining text", async t => {
    const { c, bot, release } = await setup(t, "claude");
    const note = await c.addMemory(bot.id, "Secret", { pinned: true });
    const chat = await c.createConversation(bot.id);
    const run = await c.sendMessage(chat.id, action, randomUUID());
    const cursor = await first(c, run);
    if (action === "cancel") await c.cancelRun(run.id);
    if (action === "revoke") await c.deleteMemory(bot.id, note.id, note.version);
    await release();
    const events = await Array.fromAsync(c.events(run.id, cursor, AbortSignal.timeout(12000)));
    assert.deepEqual(events.filter(e => e.type === "run.output_changed").map(e => e.change.delta), [null]);
    const done = await c.getRun(run.id);
    assert.equal(done.output, null);
    assert.equal(done.outputPreview, null);
    const trace = await c.runTrajectory(run.id);
    assert.equal(trace.activeStep, null);
    assert.equal(trace.spans.find(s => s.category === "writing").status, done.state);
    assert.doesNotMatch(JSON.stringify(trace), /hidden|diagnostics|Secret/);
    if (action === "cancel") assert.equal(done.state, "cancelled");
    else assert.equal(done.error, action === "revoke" ? "memory_context_unavailable" : "local_harness_failed");
  });
}

test("only typed assistant events can stream and file envelopes stay private across chunks", () => {
  for (const [cli, event] of [
    ["pi", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } }],
    ["opencode", { type: "text", part: { type: "text", text: "hi" } }],
    ["gemini", { type: "message", role: "assistant", delta: true, content: "hi" }],
    ["cursor", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }],
    ["copilot", { type: "assistant.message_delta", data: { deltaContent: "hi" } }],
  ]) {
    assert.equal(assistantDelta(cli, event), "hi");
    assert.equal(assistantDelta(cli, { ...event, type: "reasoning" }), undefined);
  }
  for (const start of ["{", "  \n```json\n{"]) {
    const preview = harnessPreview(() => assert.fail("exposed download"));
    for (const token of start + '"hyperbotFiles":[{"text":"secret"}]}') preview.add(token);
    preview.end(true);
  }
});

test("OpenCode reuses only the same chat's authenticated service and rejects an open endpoint", async t => {
  const { dir, start } = await harnessHost(t);
  await installStream(dir, "opencode");
  const { client: c } = await start("opencode");
  const bot = await c.createBot("Fast", "", { harnessId: "opencode" });
  const chat = () => c.createConversation(bot.id);
  const a = await chat(), b = await chat();
  const send = async room => c.sendMessage(room.id, "hello", randomUUID());
  const done = run => c.waitForRun(run.id, undefined, AbortSignal.timeout(15000));
  const run = await send(a);
  await first(c, run);
  await writeFile(join(dir, "release"), "");
  const firstReply = (await done(run)).output;
  assert.match(firstReply, /^早上好 ses_\d+$/);
  assert.equal((await done(await send(a))).output, firstReply);
  const secondReply = (await done(await send(b))).output;
  assert.match(secondReply, /^早上好 ses_\d+$/);
  assert.notEqual(secondReply, firstReply);
  await writeFile(join(dir, "insecure"), "");
  assert.equal((await done(await send(await chat()))).error, "local_harness_failed");
});

test("later chunks reach the preview while Claude still holds the final result", async t => {
  const { c, bot, dir, release } = await setup(t, "claude");
  const chat = await c.createConversation(bot.id);
  const run = await c.sendMessage(chat.id, "progress", randomUUID());
  const cursor = await first(c, run);
  await writeFile(join(dir, "middle"), "");
  for await (const e of c.events(run.id, cursor, AbortSignal.timeout(10000))) {
    if (e.type !== "run.output_changed") continue;
    assert.equal(e.change.delta, " 🌲");
    break;
  }
  const snapshot = await c.getRun(run.id);
  assert.equal(snapshot.state, "running");
  assert.equal(snapshot.outputPreview, "早上好 🌲");
  await release();
  assert.equal((await c.waitForRun(run.id)).output, snapshot.outputPreview);
});

for (const id of ["pi", "claude"]) {
  test(id + " reuses only the same authorized process, evicts idle children and resumes on disk", async t => {
    const { dir, start } = await harnessHost(t);
    await installClis(dir, [id]);
    const { client: c } = await start(id);
    const bot = await c.createBot("Fast", "", { harnessId: id });
    const newChat = () => c.createConversation(bot.id);
    async function send(chat, text) {
      const run = await c.sendMessage(chat.id, text, randomUUID());
      const result = await c.waitForRun(run.id, undefined, AbortSignal.timeout(15000));
      assert.equal(result.state, "succeeded", result.error);
      return result.output;
    }
    const pid = chat => send(chat, "inspect-process");
    const a = await newChat(), b = await newChat();
    const before = await pid(a);
    const original = JSON.parse(await send(a, "inspect-thread"));
    assert.equal(await pid(a), before);
    assert.notEqual(await pid(b), before);
    await pid(await newChat());
    await pid(await newChat());
    assert.notEqual(await pid(a), before);
    assert.throws(() => process.kill(Number(before), 0), { code: "ESRCH" });
    assert.deepEqual(JSON.parse(await send(a, "inspect-thread")), original);
    const note = await c.addMemory(bot.id, "Mint", { pinned: true });
    const withNote = await pid(a);
    await c.deleteMemory(bot.id, note.id, note.version);
    assert.notEqual(await pid(a), withNote);
    assert.notEqual(JSON.parse(await send(a, "inspect-thread")).sessionId, original.sessionId);
  });
}

test("assistant message boundaries replace tool preambles and guard the next file envelope", async t => {
  const { c, bot, release } = await setup(t, "claude");
  const chat = await c.createConversation(bot.id);
  const run = await c.sendMessage(chat.id, "new message", randomUUID());
  await release();
  const events = await Array.fromAsync(c.events(run.id, 0, AbortSignal.timeout(10000)));
  const changes = events.filter(e => e.type === "run.output_changed").map(e => e.change);
  assert.equal(changes[0].delta, "Checking…");
  assert.equal(changes[1].replace, true);
  assert.equal(changes[1].delta, "早上好");
  assert.equal((await c.getRun(run.id)).output, "早上好 🌲");
  const visible = [];
  const preview = harnessPreview(text => visible.push(text));
  preview.add("One moment");
  preview.next();
  for (const token of '```json\n{"hyperbotFiles":[{"text":"private"}]}') preview.add(token);
  preview.end(true);
  assert.deepEqual(visible, ["One moment"]);
});

test("phase mapping ignores replayed, nested and untyped activity", () => {
  const event = { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "private" } };
  assert.equal(assistantPhase("pi", event), "thinking");
  assert.equal(assistantPhase("pi", { ...event, isReplay: true }), undefined);
  assert.equal(assistantPhase("claude", { type: "system", subtype: "api_retry", error: "private" }), "retrying");
  assert.equal(assistantPhase("pi", { type: "auto_retry_start" }), "retrying");
  assert.equal(assistantPhase("copilot", { type: "assistant.reasoning_delta", data: { parentToolCallId: "other" } }), undefined);
  assert.equal(assistantPhase("gemini", { type: "thinking" }), undefined);
});

test("Codex never attaches a generated image from a cancelled turn", async t => {
  const { c, bot, dir, release } = await setup(t, "codex");
  await writeFile(join(dir, "sample.png"), rgbPng(1, 1, Buffer.alloc(3)));
  const chat = await c.createConversation(bot.id);
  const run = await c.sendMessage(chat.id, "draw", randomUUID());
  await first(c, run);
  assert.deepEqual(await c.listArtifacts(run.id), []);
  await c.cancelRun(run.id);
  await release();
  assert.equal((await c.waitForRun(run.id)).state, "cancelled");
  assert.deepEqual(await c.listArtifacts(run.id), []);
});
