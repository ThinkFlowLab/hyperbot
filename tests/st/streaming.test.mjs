import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply, startModelStream } from "../support/openai.mjs";
import { testDirectory, spawnApi, spawnWorker } from "../support/process.mjs";

test("Agent Core previews arrive before the model finishes and replay from the SDK cursor", { timeout: 35_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-stream-");
  const release = Promise.withResolvers();
  const model = await startFakeModel(t, async (body, response) => {
    if (!body.stream) {
      modelReply(response, body, { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' },
        { id: "stream-participation", model: "stream-fixture" });
      return;
    }
    const stream = startModelStream(response, { id: "live-stream", model: "stream-fixture" });
    stream.write({ reasoning_content: "private reasoning" });
    stream.write({ content: "First part🌲</DS" });
    await release.promise;
    for (const content of ["ML invoke><｜DS", "ML｜function_calls>", "secret args", "</｜DSML｜function_calls>",
      "<tool_", "call>hidden</tool_call>", "<｜｜DS", "ML｜｜ calls>", "hidden arguments",
      "</｜｜DSML｜｜ calls>", ", second part."]) stream.write({ content });
    stream.finish();
  });
  t.after(() => {
    release.resolve();
  });

  const workerToken = "stream-test-worker-token";
  const apiToken = "stream-test-owner-token-local";
  const worker = await spawnWorker(t, workerToken, { name: "stream-fixture", url: model.url, key: "loopback-fixture" });
  const server = await spawnApi(t, worker, { api: apiToken, worker: workerToken }, join(directory, "hyperbot.sqlite"), {
    HYPERBOT_PROFILE: "application",
  });
  const client = new HyperbotClient(server.address, apiToken);
  const bot = await client.createBot("Bot", "Follow the prompt.");
  const group = await client.createGroup("Live group");
  await client.addGroupMember(group.id, "bot", bot.id);
  const { runs: [run] } = await client.postGroupMessage(group.id, { input: "Stream a reply", mentionedBotIds: [bot.id] }, randomUUID());

  let first;
  const signal = AbortSignal.timeout(15_000);
  try {
    for await (const event of client.events(run.id, 0, signal)) {
      if (event.type !== "run.output_changed") continue;
      first = event;
      break;
    }
    assert.deepEqual(first?.change, { revision: 1, delta: "First part🌲" });
    const snapshot = await client.getRun(run.id);
    assert.equal(snapshot.state, "running");
    assert.equal(snapshot.output, null);
    assert.equal(snapshot.outputPreview, first.change.delta);
    assert.equal(snapshot.outputRevision, 1);
    const groupPage = await client.groupChat(group.id);
    assert.equal(groupPage.runs[0].run.outputPreview, first.change.delta);
    assert.equal(groupPage.messages.length, 1);
  } finally {
    release.resolve();
  }

  const replay = await Array.fromAsync(client.events(run.id, first.id, signal));
  assert.deepEqual(replay.filter(({ type }) => type === "run.output_changed").map(({ change }) => change), [
    { revision: 2, delta: ", second part." }, { revision: 3, delta: null },
  ]);
  assert.equal(replay.at(-1)?.state, "succeeded");
  const completed = await client.getRun(run.id);
  assert.equal(completed.output, "First part🌲, second part.");
  assert.equal(completed.outputPreview, null);
  assert.equal(completed.outputRevision, 3);
  const committed = (await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot");
  assert.deepEqual(committed.map(({ text }) => text), [completed.output]);

  const groupChanges = [];
  for await (const event of client.groupEvents(group.id, 0, signal)) {
    if (event.type === "group.run.output_changed") groupChanges.push(event.change);
    if (event.type === "group.message.created" && event.message.authorKind === "bot") break;
  }
  assert.deepEqual(groupChanges, [first.change, ...replay.filter(({ type }) => type === "run.output_changed").map(({ change }) => change)]);
});

test("Agent Core retries a broken reasoning-only stream but never replays visible content", { timeout: 60000 }, async t => {
  const { launchStack } = await import("../support/process.mjs");
  const calls = new Map();
  const model = await startFakeModel(t, async (body, response) => {
    const visible = JSON.stringify(body.messages).includes("visible-case");
    const count = (calls.get(visible) ?? 0) + 1;
    calls.set(visible, count);
    const info = { id: "stream-retry-" + count, model: "fixture" };
    const stream = startModelStream(response, info);
    if (count === 1) {
      stream.write({ reasoning_content: "private-fixture" });
      if (visible) stream.write({ content: "Visible" });
      await new Promise(resolve => setTimeout(resolve, 400));
      response.destroy();
      return;
    }
    stream.write({ content: "Recovered" });
    stream.finish("stop", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  });
  const { client } = await launchStack(t, { database: ":memory:", profile: "application",
    model: { name: "fixture", url: model.url, key: "loopback-fixture" } });
  const bot = await client.createBot("Guide", "Answer briefly.");
  for (const visible of [true, false]) {
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, visible ? "visible-case" : "private-case", randomUUID());
    const changes = [];
    const result = await client.waitForRun(run.id, e => {
      if (e.type === "run.output_changed") changes.push(e.change.delta);
    }, AbortSignal.timeout(20000));
    assert.equal(result.state, visible ? "failed" : "succeeded");
    assert.equal(calls.get(visible), visible ? 1 : 2);
    assert.doesNotMatch(JSON.stringify(changes), /private-fixture/);
    if (!visible) assert.equal(result.output, "Recovered");
    const { totals } = await client.runUsage(run.id);
    assert.equal(totals.unknownCalls, 1);
    assert.equal(totals.measuredCalls, visible ? 0 : 1);
  }
});
