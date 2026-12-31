import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { FileArtifactStore, MemoryArtifactStore } from "../../packages/persistence/dist/artifacts.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { AttachmentTools } from "../../packages/execution/dist/task-materials.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { rgbPng } from "../support/png.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

function setup(store) {
  const bot = store.createBot("Chart", "Read the original chart.");
  const peer = store.createBot("Editor", "Review charts.");
  const room = store.groups.create("Plans", localAdmin.userId);
  for (const id of [bot.id, peer.id]) store.groups.addMember(room.id, "bot", id);
  const post = (text, files = [], quote, who = bot) =>
    store.postGroup(room.id, text, [who.id], null, randomUUID(), localAdmin, files, quote).dispatch;
  return { bot, peer, room, post };
}

function chart(store, storage, post, name, color) {
  const { runs: [run] } = post("Draw " + name);
  const lease = store.claim();
  assert.equal(lease.id, run.id);
  const bytes = rgbPng(1, 1, Buffer.from(color));
  const id = randomUUID();
  storage.put(id, bytes);
  store.tools.registerArtifact({ id, name, size: bytes.length, mediaType: "image/png", runId: run.id,
    groupId: run.groupId, published: false, createdAt: new Date().toISOString() });
  store.finish(run.id, "succeeded", "Ready", null);
  store.releaseRunLease(lease);
  return { id, bytes, run };
}

for (const shared of [false, true]) test(
  `a ${shared ? "multi-user" : "single-user"} group can inspect the original image after restart without a filename`,
  { timeout: 60000 }, async t => {
  const dir = await testDirectory(t, "group-chart-");
  const database = join(dir, "state.sqlite");
  const store = new Store(database);
  const files = new FileArtifactStore(join(dir, "artifacts"));
  const { bot, room, post } = setup(store);
  const first = chart(store, files, post, "dashboard-v1.png", [255, 0, 0]);
  const last = chart(store, files, post, "dashboard-v3.png", [0, 0, 255]);
  if (shared) {
    for (const name of ["Alex", "Sam"]) store.groups.addMember(room.id, "user", store.access.createUser(name).id);
    for (const file of [first, last]) store.publishArtifact(file.id, localAdmin);
  }
  store.close();

  const followup = "还是要之前那种格式";
  const { url, requests } = await startFakeModel(t, (body, response) => {
    const pixels = body.messages.some(m => Array.isArray(m.content)
      && m.content.some(p => p.image_url?.url === "data:image/png;base64," + first.bytes.toString("base64")));
    const prompt = body.messages.findLast(m => m.role === "user" && typeof m.content === "string")?.content ?? "";
    const canOpen = prompt.includes(followup) && prompt.includes(first.id) && body.tools?.some(t => t.function.name === "read_artifact");
    const result = !body.stream ? { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' }
      : pixels ? { role: "assistant", content: "Original chart inspected." }
      : canOpen && !body.messages.some(m => m.role === "tool") ? { role: "assistant", content: null, tool_calls: [
        { id: "original", type: "function", function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: first.id }) } },
      ] } : { role: "assistant", content: "File missing." };
    modelReply(response, body, result, { id: randomUUID(), model: "fixture" });
  });
  const { client } = await launchStack(t, { database, profile: "application", model: { name: "fixture", url },
    env: { worker: { HYPERBOT_MODEL_ACCEPTS_IMAGES: "1" } } });
  const { runs: [run] } = await client.postGroupMessage(room.id, { input: followup, mentionedBotIds: [bot.id] }, randomUUID());
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.output, "Original chart inspected.", done.error ?? done.output);
  const prompt = JSON.stringify(requests.find(r => r.stream)?.messages);
  assert.ok(prompt.includes(last.id) && prompt.includes(first.id));
  assert.ok(prompt.includes("format or version"));
  assert.ok(!prompt.includes(first.bytes.toString("base64")));
  assert.deepEqual((await client.listGroupArtifacts(room.id)).map(f => f.id), shared ? [last.id, first.id] : []);
});

test("shared history follows message order, prioritizes quotes and rechecks membership", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const files = new MemoryArtifactStore();
  const { bot, peer, room, post } = setup(store);
  const upload = name => store.saveUpload(files, localAdmin, randomUUID(), room.id, name, Buffer.from("data")).file.id;
  const ids = d => store.authorizedConversationUploads(d.runs[0].id).map(x => x.id);
  const first = upload("original.csv");
  const early = post("Before");
  const initial = post("Shared", [first]);
  const later = post("Review", [], undefined, peer);
  const recent = Array.from({ length: 9 }, () => upload("new.csv"));
  for (const id of recent) post("More", [id]);
  assert.deepEqual(ids(early), []);
  assert.deepEqual(ids(later), [first]);
  assert.deepEqual(ids(post("Review")), recent.toReversed().slice(0, 8));
  assert.deepEqual(ids(post("Earlier", [], initial.message.id)), [first, ...recent.toReversed().slice(0, 7)]);
  assert.deepEqual(ids(post("Use original.csv")), [first, ...recent.toReversed().slice(0, 7)]);
  assert.ok(!ids(post("Again", [first])).includes(first));
  const read = () => new AttachmentTools(store, files).execute({}, { artifact_id: first },
    { runId: later.runs[0].id, signal: t.signal });
  assert.equal(JSON.parse((await read()).content).text, "data");
  store.groups.removeMember(room.id, "bot", peer.id);
  await assert.rejects(read(), error => error.message.includes("unavailable"));
  assert.deepEqual(ids(later), []);
  assert.ok(store.groups.hasMember(room.id, "bot", bot.id));
});

test("unshared deliveries stay with the original owner and Bot, and publication is not retroactive", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const files = new MemoryArtifactStore();
  const { peer, room, post } = setup(store);
  const file = chart(store, files, post, "chart.png", [1, 2, 3]);
  const ids = d => store.authorizedConversationUploads(d.runs[0].id).map(x => x.id);
  const mine = post("Again");
  assert.deepEqual(ids(mine), [file.id]);
  assert.deepEqual(store.authorizedInputArtifacts(mine.runs[0].id), []);
  const theirs = post("Earlier", [], undefined, peer);
  assert.deepEqual(ids(theirs), []);
  const guest = store.access.createUser("Guest");
  store.groups.addMember(room.id, "user", guest.id);
  assert.deepEqual(ids(mine), []);
  assert.deepEqual(ids(post("Again")), []);
  assert.ok(store.publishArtifact(file.id, localAdmin).published);
  assert.deepEqual(ids(theirs), []);
  assert.deepEqual(ids(post("Again", [], undefined, peer)), [file.id]);
  const reply = store.groups.messages(room.id).find(m => m.runId === file.run.id && m.authorKind === "bot");
  for (let i = 0; i < 8; i++) {
    const upload = store.saveUpload(files, localAdmin, randomUUID(), room.id, "new.csv", Buffer.from("data"));
    post("Share", [upload.file.id]);
  }
  assert.ok(!ids(post("Again")).includes(file.id));
  assert.equal(ids(post("Use this layout", [], reply.id, peer))[0], file.id);
});

test("private history includes delivered versions beyond the last turn, scoped to this conversation", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const files = new MemoryArtifactStore();
  const bot = store.createBot("Chart", "Read previous charts.");
  const chat = () => store.createConversation(bot.id, localAdmin.userId).id;
  const thread = chat();
  const send = (text, id = thread) => store.enqueue(bot.id, id, text, randomUUID()).run;
  const post = text => ({ runs: [send(text)] });
  const ids = run => store.authorizedConversationUploads(run.id).map(x => x.id);
  const first = chart(store, files, post, "v1.png", [1, 2, 3]);
  const last = chart(store, files, post, "v3.png", [4, 5, 6]);
  const next = send("Thanks");
  assert.deepEqual(store.authorizedInputArtifacts(next.id).map(x => x.id), [last.id]);
  assert.deepEqual(ids(next), [first.id]);
  assert.equal(store.claim().id, next.id);
  store.finish(next.id, "succeeded", "Welcome", null);
  const followup = send("Use the earlier layout");
  assert.deepEqual(store.authorizedInputArtifacts(followup.id), []);
  assert.deepEqual(ids(followup), [last.id, first.id]);
  assert.deepEqual(ids(send("Reuse v1.png")), [first.id, last.id]);
  assert.deepEqual(ids(send("Reuse v1.png", chat())), []);
});

test("group history cannot cross rooms or bypass the context history switch", async t => {
  const path = join(await testDirectory(t, "history-switch-"), "db.sqlite");
  let store = new Store(path);
  t.after(() => store.close());
  const files = new MemoryArtifactStore();
  const { bot, post } = setup(store);
  const first = chart(store, files, post, "original.png", [1, 2, 3]);
  store.publishArtifact(first.id, localAdmin);
  const other = store.groups.create("Other", localAdmin.userId);
  store.groups.addMember(other.id, "bot", bot.id);
  const foreign = store.postGroup(other.id, "original.png", [bot.id], null, randomUUID(), localAdmin).dispatch.runs[0];
  assert.deepEqual(store.authorizedConversationUploads(foreign.id), []);
  const run = post("original.png").runs[0];
  assert.deepEqual(store.authorizedConversationUploads(run.id).map(x => x.id), [first.id]);
  store.close();
  store = new Store(path, new FeatureSwitches("context-history"));
  assert.deepEqual(store.authorizedConversationUploads(run.id), []);
});
