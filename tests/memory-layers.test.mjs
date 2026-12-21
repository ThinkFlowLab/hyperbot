import assert from "node:assert/strict";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

async function open(t) {
  const store = new Store(":memory:");
  const token = "memory-lifecycle-owner-token";
  const app = createApi({ store, token, runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "OK" }; } }, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const owner = new HyperbotClient(base, token);
  const { id } = await owner.createBot("Analyst", "Review documents");
  return { store, owner, id };
}

test("topic evidence counts distinct authorized conversations and follows revision provenance", async t => {
  const { owner, id } = await open(t);
  const a = await owner.createConversation(id), b = await owner.createConversation(id);
  async function remember(chat, text) {
    const run = await owner.sendMessage(chat.id, text, crypto.randomUUID());
    assert.equal((await owner.waitForRun(run.id, undefined, AbortSignal.timeout(5000))).state, "succeeded");
    return owner.addMemory(id, text, { tags: ["format"], sourceRunId: run.id });
  }
  await remember(a, "Keep summaries brief.");
  await remember(a, "Use a table.");
  const observations = async () => (await owner.memoryProfile(id)).observations;
  assert.equal((await observations())[0].conversations, 1);
  const third = await remember(b, "Use headings.");
  assert.equal((await observations())[0].conversations, 2);
  await owner.deleteMemory(id, third.id);
  assert.equal((await observations())[0].conversations, 1);
});
