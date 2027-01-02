import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../../packages/persistence/dist/store.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";

test("an earlier day's preference survives steering, a one-off exception and a cold restart", { timeout: 45_000 }, async t => {
  const database = join(await testDirectory(t, "hb-continuity-"), "notes.sqlite");
  const signature = "Cobalt-" + randomUUID();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 86_400_000 });
  const store = new Store(database);
  const bot = store.createBot("Writer", "Apply saved preferences unless this request overrides them.");
  const note = store.addMemory(bot.id, "Sign cobalt briefs with " + signature, { pinned: true });
  store.close();
  t.mock.timers.reset();

  const started = Promise.withResolvers();
  const amended = "For this brief only, sign TEMP instead.";
  const provider = await startFakeModel(t, (body, response) => {
    const text = JSON.stringify(body.messages);
    const meta = { id: randomUUID(), model: "continuity" };
    if (!body.stream) return modelReply(response, body, { role: "assistant", content: "" }, meta);
    if (text.includes("First brief") && !text.includes(amended)) {
      started.resolve();
      return;
    }
    const value = text.includes(amended) ? "TEMP" : text.includes(signature) ? signature : "unknown";
    modelReply(response, body, { role: "assistant", content: value }, meta);
  });
  const boot = () => launchStack(t, { database, model: { name: "continuity", url: provider.url }, profile: "application" });
  const first = await boot();
  const chat = await first.client.createConversation(bot.id);
  const run = await first.client.sendMessage(chat.id, "First brief. Sign the cobalt brief.", randomUUID());
  await started.promise;
  const receipt = await first.client.postMessage(chat.id, { input: amended, steerIfActive: true }, randomUUID());
  assert.equal(receipt.steering.runId, run.id);
  assert.equal((await first.client.waitForRun(run.id, undefined, t.signal)).output, "TEMP");
  await stop(first.server.child);
  await stop(first.worker.child);

  const { client } = await boot();
  const next = await client.createConversation(bot.id);
  const fresh = await client.sendMessage(next.id, "Sign the cobalt brief with my saved signature.", randomUUID());
  assert.equal((await client.waitForRun(fresh.id, undefined, t.signal)).output, signature);
  const saved = (await client.listMemories(bot.id)).find(m => m.id === note.id);
  assert.equal(saved.version, note.version);
  assert.equal(saved.text, note.text);
});

test("retrying a failed reviewer after restart publishes the draft and review exactly once", { timeout: 45_000 }, async t => {
  const database = join(await testDirectory(t, "hb-review-"), "room.sqlite");
  const draft = "Draft: The service recovered at 14:10 UTC.";
  const review = "Review: Include the affected region.";
  let reviewer, drafts = 0, reviews = 0;
  const provider = await startFakeModel(t, (body, response) => {
    const text = JSON.stringify(body.messages);
    const meta = { id: randomUUID(), model: "review" };
    const send = content => modelReply(response, body, { role: "assistant", content }, meta);
    if (text.includes("ignore|respond|intervene")) return send('{"decision":"respond","effort":"quick","reason":"fixture"}');
    if (!body.stream) return send("");
    if (text.includes("Check the posted update")) {
      assert.ok(text.includes(draft));
      if (++reviews === 1) {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "fixture failure" } }));
        return;
      }
      return send(review);
    }
    drafts++;
    assert.match(text, /delegate\.public_reply/);
    modelReply(response, body, { role: "assistant", content: null, tool_calls: [{
      id: "review", type: "function", function: { name: "delegate", arguments: JSON.stringify({
        bot_id: reviewer.id, instruction: "Check the posted update", summary: "Private coordination",
        public_reply: draft, artifact_ids: [],
      }) },
    }] }, meta);
  });
  const boot = () => launchStack(t, { database, model: { name: "review", url: provider.url }, profile: "application" });
  const first = await boot();
  const writer = await first.client.createBot("Writer", "Post a draft.");
  reviewer = await first.client.createBot("Reviewer", "Review the posted draft.");
  const room = await first.client.createGroup("Incident");
  for (const bot of [writer, reviewer]) await first.client.addGroupMember(room.id, "bot", bot.id);
  const { runs: [run] } = await first.client.postGroupMessage(room.id, {
    input: "Draft an update and have Reviewer check it.", audience: "collaborate", mentionedBotIds: [writer.id],
  }, randomUUID());
  const failed = await first.client.waitForRun(run.id, undefined, t.signal);
  assert.equal(failed.state, "failed");
  assert.ok(failed.childRunId);
  await stop(first.server.child);
  await stop(first.worker.child);
  const { client } = await boot();
  const key = randomUUID();
  await client.retryHandoff(failed.childRunId, key);
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.state, "succeeded");
  await client.retryHandoff(failed.childRunId, key);
  assert.equal(drafts, 1);
  assert.equal(reviews, 2);
  const posted = (await client.listGroupMessages(room.id)).filter(message => message.authorKind === "bot");
  assert.deepEqual(posted.map(m => [m.authorId, m.text]), [[writer.id, draft], [reviewer.id, review]]);
});
