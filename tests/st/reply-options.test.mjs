import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseChatCommand } from "../../packages/sdk/dist/index.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { testDirectory, launchStack } from "../support/process.mjs";

test("reply settings survive restart, suppress progress and bind the original request key", async t => {
  const db = join(await testDirectory(t, "reply-restart-"), "db.sqlite");
  const replyOptions = { reasoningEffort: "off", progress: { mode: "off" } };
  let store = new Store(db);
  const bot = store.createBot("Writer", "Help.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const send = options => store.enqueue(bot.id, chat.id, "/status", "key", localAdmin, { messageScoped: true, replyOptions: options });
  const { run } = send(replyOptions);
  store.close();
  store = new Store(db);
  t.after(() => store.close());
  assert.deepEqual(store.replyOptions(run.id), replyOptions);
  assert.equal(send(replyOptions).run.id, run.id);
  assert.equal(send(undefined), undefined);
  assert.equal(send({ reasoningEffort: "high" }), undefined);
  const claimed = store.claim();
  assert.equal(claimed.id, run.id);
  assert.deepEqual(store.recordRunProgress(run.id, { kind: "result", text: "Working" }), { recorded: false, reason: "disabled" });
  assert.equal(store.getRun(run.id).progressUpdates, undefined);
});

test("headless controls, private reasoning and group reply options reach the actual Worker", { timeout: 55000 }, async t => {
  const calls = [];
  const model = await startFakeModel(t, (body, response) => {
    calls.push(body);
    modelReply(response, body, { role: "assistant", content: "@Reviewer please reply" }, { id: randomUUID(), model: body.model });
  });
  const { client } = await launchStack(t, { database: ":memory:", model: { name: "deepseek-flash", url: model.url }, profile: "application" });
  const bot = await client.createBot("Writer", "Help.");
  const chat = await client.createConversation(bot.id);
  const key = randomUUID();
  const send = (input, replyOptions, extra = {}) => client.postMessage(chat.id, { input, replyOptions, ...extra }, key);
  for (const options of [null, [], { toolMode: "text" }, { reasoningEffort: "urgent" }, { force: true },
    { progress: { opening: "no" } }, { progress: { mode: 0 } }, { progress: { checkinIntervalMs: 4999 } },
    { progress: { checkinIntervalMs: 86400001 } }, { progress: { checkinIntervalMs: 5000.5 } }]) {
    await assert.rejects(send("Hello", options), { status: 400, code: "invalid_reply_options" });
  }
  await assert.rejects(send("Hello", {}, { steerIfActive: true }), { status: 400 });
  await assert.rejects(send("Hello", undefined, { control: "cancel" }), { status: 400 });
  await assert.rejects(send("", { progress: {} }, { control: "status" }), { status: 400 });
  assert.equal(calls.length, 0);
  assert.equal(parseChatCommand("/stop"), "cancel");
  assert.equal(parseChatCommand("please /stop"), undefined);
  const first = await send("/stop", { progress: { opening: false, mode: "auto" }, reasoningEffort: "high" });
  const replay = await send("/stop", { reasoningEffort: "high", progress: { mode: "auto", opening: false } });
  assert.equal(replay.runs[0].id, first.runs[0].id);
  await assert.rejects(send("/stop", { reasoningEffort: "low" }), { status: 409 });
  await assert.rejects(client.controlConversation(chat.id, "cancel", key), { status: 409 });
  const finish = async run => {
    const done = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(done.state, "succeeded", done.error);
    assert.equal(done.output, "@Reviewer please reply");
  };
  await finish(first.runs[0]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].thinking?.type, "enabled");
  assert.equal(calls[0].reasoning_effort, "high");
  assert.equal(first.message.text, "/stop");
  const literal = "/final\n" + "x".repeat(300);
  const second = await client.postMessage(chat.id, { input: literal, replyOptions: {
    reasoningEffort: "off", progress: { mode: "off", opening: true },
  } }, randomUUID());
  await finish(second.runs[0]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].thinking?.type, "disabled");
  assert.ok(!calls[1].tools?.some(t => t.function.name === "report_progress"));
  assert.equal(second.message.text, literal);
  assert.ok(calls[1].messages.some(m => m.role === "user"
    && (m.content === literal || m.content.includes(JSON.stringify(literal)))));
  const group = await client.createGroup("Public");
  const reviewer = await client.createBot("Reviewer", "Check.");
  for (const member of [bot, reviewer]) await client.addGroupMember(group.id, "bot", member.id);
  const groupKey = randomUUID();
  const post = extra => client.postGroupMessage(group.id, { input: "/status", mentionedBotIds: [bot.id], ...extra }, groupKey);
  await assert.rejects(post({ control: "cancel" }), { status: 400 });
  await assert.rejects(post({ replyOptions: { toolMode: "unknown" } }), { status: 400 });
  const options = { toolMode: "text", reasoningEffort: "off", progress: { checkinIntervalMs: 0 } };
  const groupTurn = await post({ replyOptions: options });
  await finish(groupTurn.runs[0]);
  await assert.rejects(post({}), { status: 409 });
  assert.equal((await post({ replyOptions: options })).runs[0].id, groupTurn.runs[0].id);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].thinking?.type, "disabled");
  assert.deepEqual(calls[2].tools?.map(t => t.function.name) ?? [], []);
  const normal = await client.postGroupMessage(group.id, {
    input: "Display the example", mentionedBotIds: [bot.id],
  }, randomUUID());
  await finish(normal.runs[0]);
  assert.ok(calls[3].tools.some(t => t.function.name === "invite_speakers"));
  assert.equal((await client.groupChat(group.id)).runs.length, 2);
});

test("the main request starts first and its output cancels a stalled optional preview", { timeout: 35000 }, async t => {
  const order = [];
  const closed = Promise.withResolvers();
  let main, startedAt, openingAt;
  const model = await startFakeModel(t, (body, response) => {
    order.push(body.stream ? "main" : "opening");
    if (body.stream) {
      startedAt = performance.now();
      main = () => modelReply(response, body, { role: "assistant", content: "Complete." }, { id: randomUUID(), model: body.model });
    } else {
      openingAt = performance.now();
      response.once("close", () => closed.resolve(performance.now()));
      main();
    }
  });
  const { client } = await launchStack(t, { database: ":memory:", model: { name: "deepseek-flash", url: model.url }, profile: "application" });
  const bot = await client.createBot("Writer", "Help.");
  const chat = await client.createConversation(bot.id);
  const { runs: [run] } = await client.postMessage(chat.id, { input: "/final", replyOptions: { progress: { opening: true } } }, randomUUID());
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.output, "Complete.", done.error);
  assert.deepEqual(order, ["main", "opening"]);
  const closedAt = await Promise.race([closed.promise, sleep(2000, null, { ref: false }).then(() => assert.fail("orphaned opening"))]);
  t.diagnostic(`Opening arrived ${Math.round(openingAt - startedAt)} ms after the main request and closed ${Math.round(closedAt - openingAt)} ms after its answer`);
  assert.ok(closedAt - openingAt < 3500, "preview must be cancelled before its four-second deadline");
  assert.equal((await client.runUsage(run.id)).totals.calls, 2);
});

test("preview provider errors and deadline expiry cannot discard or retry the main answer", { timeout: 45000 }, async t => {
  const calls = [];
  let failure, reply, opening;
  const model = await startFakeModel(t, (body, response) => {
    calls.push(body.stream ? "main" : "opening");
    if (body.stream) {
      reply = () => modelReply(response, body, { role: "assistant", content: "Only answer" }, { id: randomUUID(), model: body.model });
    } else if (failure === "timeout") {
      response.on("close", () => opening.resolve());
    } else {
      response.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "preview failed" } }));
      opening.resolve();
    }
  });
  const { client } = await launchStack(t, { database: ":memory:", model: { name: "deepseek-flash", url: model.url }, profile: "application" });
  const bot = await client.createBot("Writer", "Help.");
  for (failure of ["timeout", "rejection"]) {
    opening = Promise.withResolvers();
    const chat = await client.createConversation(bot.id);
    const { runs: [run] } = await client.postMessage(chat.id, { input: "X".repeat(300) }, randomUUID());
    await opening.promise;
    await sleep(150);
    reply();
    const done = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(done.state, "succeeded", done.error);
    assert.equal(done.output, "Only answer");
    assert.equal(done.outputPreview ?? null, null);
    assert.deepEqual(calls.splice(0), ["main", "opening"]);
    assert.equal((await client.runUsage(run.id)).totals.calls, 2);
  }
});
