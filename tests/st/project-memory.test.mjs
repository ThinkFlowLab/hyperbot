import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { projectBot } from "../../examples/project-memory.mjs";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";

test("project Bots isolate owner memory across projects, applications and restarts", { timeout: 70_000 }, async t => {
  const database = join(await testDirectory(t, "project-memory-"), "state.sqlite");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const model = "project-memory";
  const received = [];
  const fixture = await startFakeModel(t, (body, response) => {
    const { bot_notes } = JSON.parse(body.messages.findLast(m => m.role === "user").content);
    received.push(bot_notes);
    modelReply(response, body, { role: "assistant", content: bot_notes.join(" ") }, { id: randomUUID(), model });
  });
  const launch = () => launchStack(t, { database, tokens, model: { name: model, url: fixture.url } });
  let stack = await launch();
  const admin = stack.client;
  const owner = await admin.createUser("Owner");
  const reader = await admin.createUser("Reader");
  const app = await admin.createApplication("Projects", ["bots"]);
  const otherApp = await admin.createApplication("Other", ["bots"]);
  const key = await admin.issueAppCredential(app.id, owner.id);
  const readerKey = await admin.issueAppCredential(app.id, reader.id);
  const client = token => new HyperbotClient(stack.server.address, token);
  const alice = client(key);
  const peer = client(readerKey);
  const projectId = "north/季报";
  const note = "The release code is Orchid.";
  const separate = "The release code is Glacier.";
  for (const invalid of [" ", null, "\ud800"]) await assert.rejects(projectBot(alice, invalid), TypeError);
  const [first, replay] = await Promise.all([projectBot(alice, projectId), projectBot(alice, projectId)]);
  assert.equal(first.id, replay.id);
  assert(!JSON.stringify(first).includes(projectId));
  const second = await projectBot(alice, "south/季报");
  const differentOwner = await projectBot(peer, projectId);
  const differentApp = await projectBot(client(await admin.issueAppCredential(otherApp.id, owner.id)), projectId);
  assert.equal(new Set([first.id, second.id, differentOwner.id, differentApp.id]).size, 4);

  async function send(sdk, bot, text) {
    const conversation = await sdk.createConversation(bot.id);
    const run = await sdk.sendMessage(conversation.id, text, randomUUID());
    const final = await sdk.waitForRun(run.id, undefined, t.signal);
    assert.equal(final.state, "succeeded");
    return final;
  }
  const source = await send(alice, first, `Remember: ${note}`);
  assert.equal(source.output, "Saved to private memory.");
  await send(alice, second, `Remember: ${separate}`);
  assert.equal(fixture.requests.length, 0);
  await stop(stack.server.child);
  await stop(stack.worker.child);
  stack = await launch();

  const reopened = client(key);
  const restored = await projectBot(reopened, projectId);
  assert.equal(restored.id, first.id);
  const [entry] = await reopened.exportMemories(restored.id);
  assert.equal(entry.createdFrom.runId, source.id);
  assert.equal(entry.createdFrom.userId, owner.id);
  assert.equal(entry.visibility, "private");
  assert.deepEqual(await client(readerKey).listMemories(differentOwner.id), []);
  await assert.rejects(client(readerKey).exportMemories(first.id), { status: 404, code: "bot_not_found" });
  await assert.rejects(reopened.updateMemory(second.id, entry.id, { text: "wrong project" }), { status: 404 });
  for (const [bot, expected] of [[restored, note], [second, separate]]) {
    const run = await send(reopened, bot, "What is the release code?");
    assert.equal(run.output, expected);
  }
  assert.deepEqual(received, [[note], [separate]]);
  await reopened.shareBot(first.id, app.id, reader.id);
  await assert.rejects(projectBot(reopened, projectId), /active shares/);
  await assert.rejects(client(readerKey).exportMemories(first.id), { status: 404, code: "bot_not_found" });
});
