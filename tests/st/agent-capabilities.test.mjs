import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { archiveNotes, signatureRequest } from "../support/buried-preference.mjs";
import { Store } from "../../packages/persistence/dist/store.js";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { recallMemories, semanticHits } from "../../packages/memory/dist/index.js";
import { cosineSearch, semanticMemoryPlugin } from "../../packages/memory-semantic/dist/index.js";
import { skillCatalogPlugin } from "../../packages/skills/dist/index.js";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { filesystemSkillsPlugin } from "../../packages/skills-filesystem/dist/index.js";

const scope = { botId: "bot", userId: "owner", conversationId: "private", runId: "run", appId: null,
  groupId: null, signal: new AbortController().signal };

test("1,000 skills expose bounded metadata, lazy resources, explicit invocation and revision guards", async t => {
  const directory = mkdtempSync(join(tmpdir(), "hb-catalog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  function write(name, text, flags = "") {
    mkdirSync(join(directory, name), { recursive: true });
    writeFileSync(join(directory, name, "SKILL.md"), `---\nname: ${name}\ndescription: Report ${name}\n${flags}---\n${text}`);
  }
  for (let i = 0; i < 1000; i++) write("report-" + i, "Private body " + i);
  write("manual", "Explicit only", "disable-model-invocation: true\n");
  write("bad", "");
  writeFileSync(join(directory, "bad", "SKILL.md"), "malformed");
  symlinkSync(join(directory, "report-1"), join(directory, "link"));
  mkdirSync(join(directory, "report-987", "references"));
  writeFileSync(join(directory, "report-987", "references", "note.txt"), "Resource");
  for (let index = 0; index < 11; index++) {
    writeFileSync(join(directory, "report-987", "references", `part-${index}.txt`), "Extra resource");
  }
  const grants = [{ botId: "bot", userId: "owner" }];
  let source, catalog;
  filesystemSkillsPlugin([{ directory, grants }]).activate({ contribute: (_, value) => { source = value; } });
  let loads = 0;
  skillCatalogPlugin([source]).activate({
    require: () => ({ async loadSkill(_, content, signal, resources) { loads++; return { content, resources }; } }),
    contribute: (_, value) => { catalog = value; },
  });
  assert.deepEqual(catalog.definitions({ ...scope, userId: "other" }), []);
  const [read, search] = catalog.definitions(scope);
  assert(JSON.stringify(read).length < 1024);
  for (const { definition } of [read, search]) {
    assert.match(definition.description, /only when the user requests the matching workflow/i);
    assert.match(definition.description, /explicitly invokes \/name/i);
    assert.match(definition.description, /skip .*informational questions/i);
  }
  const hits = await catalog.execute(search, { query: "report-987" }, scope);
  assert.equal(JSON.parse(hits.content)[0].name, "report-987");
  assert.equal(loads, 0);
  assert.match((await catalog.execute(read, { name: "report-987" }, scope)).content, /Private body 987/);
  assert.equal(loads, 1);
  assert.equal((await catalog.execute(read, { name: "report-987", path: "references/note.txt" }, scope)).content, "Resource");
  await assert.rejects(catalog.execute(read, { name: "report-987", path: "../secret" }, scope));
  await assert.rejects(catalog.execute(read, { name: "manual" }, scope));
  const explicit = { ...scope, explicitSkill: "manual" };
  assert.match(catalog.definitions(explicit)[0].definition.description, /explicitly selected manual/);
  assert.match((await catalog.execute(catalog.definitions(explicit)[0], { name: "manual" }, explicit)).content, /Explicit only/);
  write("report-987", "Changed");
  await assert.rejects(catalog.execute(read, { name: "report-987" }, scope), /revision/);
  const [changed] = catalog.definitions(scope);
  assert.match((await catalog.execute(changed, { name: "report-987" }, scope)).content, /Changed/);
  writeFileSync(join(directory, "report-987", "references", "overflow.txt"), "Extra resource");
  assert.equal(source(scope).find(({ name }) => name === "report-987").resources.length, 12);
  const [bounded] = catalog.definitions(scope);
  grants.length = 0;
  await assert.rejects(catalog.execute(bounded, { name: "report-987" }, scope));
});

test("indexed and semantic recall recover old notes without leaking stale or private versions", async t => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const bot = db.createBot("Writer", "Write");
  const other = db.createBot("Peer", "Write");
  const context = { ...scope, botId: bot.id };
  const secret = db.addMemory(other.id, "Foreign");
  const note = db.addMemory(bot.id, "我不吃花生，订餐请避开花生制品。", { tags: ["ＣＯＢＡＬＴ"] });
  for (let i = 0; i < 1000; i++) db.addMemory(bot.id, "无关记录 " + i);
  assert(db.recallCandidates(bot.id, "订餐记得避开花生", 100).some(m => m.id === note.id));
  assert.deepEqual(db.searchMemories(bot.id, "cobalt").map(m => m.id), [note.id]);
  let retriever;
  const query = "我有什么饮食禁忌";
  const vectors = [note, secret].map(({ id, version }) => ({ id, version, vector: [1, 0] }));
  let embeddings = 0;
  semanticMemoryPlugin(cosineSearch(async () => { embeddings++; return [1, 0]; }, () => vectors)).activate({
    require: () => ({ rankMemory: async () => [] }), provide: (_, value) => { retriever = value; },
  });
  const semantic = await semanticHits(retriever, db, context, query, undefined, scope.signal);
  assert.deepEqual(semantic.map(m => m.id), [note.id]);
  const notes = await recallMemories(retriever, query, db.recallCandidates(bot.id, query, 100), scope.signal, semantic);
  assert.equal(notes.get(note.text), note.id);
  const store = { memoryEnabled: () => true, ownsBot: () => true, isTeamDraft: () => false, toolScope: () => context };
  const search = new BotMemorySearch(store, db, retriever);
  const [lookup, detail] = search.definitions(context);
  const find = async query => JSON.parse((await search.execute(lookup, { query }, context)).content).matches;
  assert.equal((await find(query))[0].id, note.id);
  assert.equal(embeddings, 1, "same-turn automatic and explicit searches reuse revision references");
  assert.equal(JSON.parse((await search.execute(detail, { id: note.id }, context)).content).revisions[0].version, 1);
  context.groupId = "group";
  assert.deepEqual(await find(query), []);
  await assert.rejects(search.execute(detail, { id: note.id }, context));
  context.groupId = null;
  db.updateMemory(bot.id, note.id, { text: "只需避开芝麻", tags: [], expectedVersion: 1 });
  assert.deepEqual(await find(query), []);
  assert.equal(db.searchMemories(bot.id, "花生").length, 0);
  retriever.semanticCandidates = async () => { throw new Error("offline"); };
  assert.equal((await find("芝麻"))[0].id, note.id);
  db.deleteMemory(bot.id, note.id);
  assert.equal(db.searchMemories(bot.id, "芝麻").length, 0);
});

test("an interrupted SQLite index backfill resumes at its committed cursor", t => {
  const root = mkdtempSync(join(tmpdir(), "hb-rebuild-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "store.sqlite");
  const db = new Store(file);
  const bot = db.createBot("Archive", "Keep notes.");
  db.addMemory(bot.id, "始终保留");
  for (let i = 0; i < 260; i++) db.addMemory(bot.id, "普通记录 " + i);
  const last = db.addMemory(bot.id, "需要重建");
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec("DELETE FROM memory_fts WHERE rowid > 1; INSERT INTO memory_index_progress VALUES(1);");
  raw.close();
  const reopened = new Store(file);
  t.after(() => reopened.close());
  assert.equal(reopened.searchMemories(bot.id, "始终保留").length, 1);
  assert.equal(reopened.searchMemories(bot.id, "需要重建")[0].id, last.id);
});

test("HX-73 keeps the saved signature out of initial recall but available to focused search", t => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const bot = db.createBot("Writer", "Write");
  const saved = db.addMemory(bot.id, "The cobalt release brief uses the signature LARK-12345678.");
  assert.equal(new Set(archiveNotes).size, 140);
  for (const note of archiveNotes) db.addMemory(bot.id, note);
  const initial = db.recallCandidates(bot.id, signatureRequest, 100);
  assert(initial.length > 0);
  assert(!initial.some(entry => entry.id === saved.id));
  assert.equal(db.searchMemories(bot.id, "cobalt release brief signature")[0]?.id, saved.id);
});

test("explicit memory search can cover a missing term without overriding focused or diverse results", async t => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const bot = db.createBot("Travel", "Plan routes");
  const context = { ...scope, botId: bot.id };
  const shared = { visibility: "shared" };
  const copies = Array.from({ length: 6 }, (_, i) =>
    db.addMemory(bot.id, `行程记录 早班登记 车票归档 编号 ${i}`, shared));
  const other = db.addMemory(bot.id, "车票需要打印", shared);
  const target = db.addMemory(bot.id, "行程记录使用南站", { tags: ["ＣＥＤＡＲ"] });
  const peer = db.createBot("Other", "Plan routes");
  const secret = db.addMemory(peer.id, "行程记录 CEDAR", shared);
  let order = [...copies, other, secret, target].map(m => m.id);
  const retriever = { retrieveIds: () => order };
  const store = { memoryEnabled: () => true, ownsBot: () => true, isTeamDraft: () => false, toolScope: () => context };
  const search = new BotMemorySearch(store, db, retriever);
  const request = "CEDAR 行程记录 车票";
  async function lookup(query, limit) {
    const result = await search.execute(search.definitions(context)[0], { query, limit }, context);
    const hits = JSON.parse(result.content).matches;
    assert.deepEqual(result.memoryReferences, hits);
    return hits.map(m => m.id);
  }
  const automatic = await recallMemories(retriever, request, [...copies, target], context.signal);
  assert.deepEqual([...automatic.values()], order.slice(0, 5));
  assert.deepEqual(await lookup(request, 1), order.slice(0, 1));
  for (const limit of [2, 3, 5]) {
    assert.deepEqual(await lookup(request, limit), [...order.slice(0, limit - 1), target.id]);
  }
  assert.deepEqual(await lookup("行程记录 车票", 3), order.slice(0, 3));
  assert.deepEqual(await lookup("南站 行程记录", 2), [copies[0].id, target.id]);
  assert.deepEqual(await lookup(request + " 2", 3), order.slice(0, 3), "keep a unique match in the last slot");
  context.groupId = "group";
  assert.deepEqual(await lookup(request, 3), order.slice(0, 3));
  context.groupId = null;
  order = [other.id, ...order];
  assert.deepEqual(await lookup(request, 3), order.slice(0, 3));
  order = copies.map(m => m.id);
  assert.deepEqual(await lookup(request, 3), order.slice(0, 3), "respect provider exclusions");
});

test("saved preferences can be rechecked after a correction despite a stale private turn", { timeout: 45_000 }, async t => {
  const prompts = [];
  let fullRequest = false;
  const { client } = await nativeProduct(t, body => {
    const { results, call } = modelTurn(body);
    if (!results.length) {
      const memory = body.tools.find(t => t.function.name === "search_bot_memory").function;
      assert.match(memory.description, /distinctive terms/);
      prompts.push(body.messages.filter(m => m.role === "system").map(m => m.content).join(" "));
      if (fullRequest) return call("sentence", "search_bot_memory", { query: signatureRequest });
      return call("broad", "search_bot_memory", { query: "archive receipt" });
    }
    if (fullRequest) return answer(results[0].content.match(/LARK-[0-9]+/)?.[0] ?? "missing");
    if (results.length === 1) {
      assert.doesNotMatch(results[0].content, /LARK-/);
      return call("focused", "search_bot_memory", { query: "cobalt" });
    }
    const signature = results[1].content.match(/LARK-[0-9]+/)?.[0];
    return answer(signature ?? "missing");
  });
  const bot = await client.createBot("Writer", "Use saved preferences.");
  const first = await client.createConversation(bot.id);
  const pref = "The cobalt release brief uses the signature LARK-1234.";
  const command = await client.sendMessage(first.id, "Remember: " + pref, randomUUID());
  assert.equal((await client.waitForRun(command.id, undefined, t.signal)).state, "succeeded");
  const note = (await client.listMemories(bot.id)).find(entry => entry.text === pref);
  assert.ok(note);
  assert.equal(prompts.length, 0);
  for (const text of archiveNotes) await client.addMemory(bot.id, text);
  async function lookup() {
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, signatureRequest, randomUUID());
    return (await client.waitForRun(run.id, undefined, t.signal)).output;
  }
  assert.equal(await lookup(), "LARK-1234");
  await client.updateMemory(bot.id, note.id, { text: "The cobalt release brief uses the signature LARK-9876.",
    expectedVersion: note.version });
  assert.equal(await lookup(), "LARK-9876");
  fullRequest = true;
  assert.equal(await lookup(), "LARK-9876");
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) assert.match(prompt, /current saved notes over a past reply/);
});
