import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../../packages/persistence/dist/store.js";
import { persistenceServices } from "../../packages/persistence/dist/ports.js";
import { indexedSemanticMemoryPlugin } from "../../packages/memory-semantic/dist/index.js";
import { semanticHits } from "../../packages/memory/dist/index.js";

test("the optional index embeds only visible revisions and removes deleted notes", async t => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const bot = db.createBot("Travel", "Assist");
  const calls = [];
  let provider;
  const port = persistenceServices.memories;
  const plugin = indexedSemanticMemoryPlugin(port, async texts => {
    calls.push(texts);
    return texts.map(text => /住宿|酒店/.test(text) ? [1, 0] : [0, 1]);
  });
  await plugin.activate({ require: s => s === port ? db : {}, onDispose: fn => t.after(fn),
    provide: (_, value) => { provider = value; } });
  const a = db.addMemory(bot.id, "偏好连锁酒店");
  db.addMemory(bot.id, "坐动车", {visibility:"shared"});
  const lookup = (runId, visibility) => semanticHits(provider, db, { botId: bot.id, runId },
    "推荐住宿", visibility, AbortSignal.timeout(2000));
  assert.deepEqual((await lookup("first")).map(m => m.id), [a.id]);
  assert.deepEqual(await lookup("public","shared"), []);
  assert.deepEqual(calls[1], ["推荐住宿", "坐动车"]);
  await lookup("warm");
  assert.deepEqual(calls[2], ["推荐住宿"]);
  db.updateMemory(bot.id, a.id, {text:"住帐篷"});
  assert.deepEqual(await lookup("changed"), []);
  assert.deepEqual(calls[3], ["推荐住宿", "住帐篷"]);
  db.deleteMemory(bot.id, a.id);
  assert.deepEqual(await lookup("deleted"), []);
  assert.deepEqual(calls[4], ["推荐住宿"]);
});
