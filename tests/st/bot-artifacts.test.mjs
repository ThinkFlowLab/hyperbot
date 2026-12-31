import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

const token = "bot-artifacts-owner-token";

test("Bot library lists private produced and uploaded files for the owner only", async (t) => {
  const store = new Store(":memory:");
  const app = createApi({ store, runtime: { execute: async () => assert.fail("Unexpected execution") }, token,
    memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns() });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(base, token);
  const bot = store.createBot("Writer", "Write files.");
  const other = store.createBot("Other", "Other files.");
  const conversation = store.createConversation(bot.id, "local-owner");
  const run = store.enqueue(bot.id, conversation.id, "Save a report.", randomUUID()).run;
  const file = (name, runId) => {
    const id = randomUUID();
    store.tools.registerArtifact({ id, runId, groupId: null, name, size: 4, mediaType: "text/plain",
      published: false, createdAt: new Date().toISOString() });
    return id;
  };
  const produced = file("report.txt", run.id);
  const upload = randomUUID();
  store.tools.recordUpload({ id: upload, runId: null, groupId: null, name: "notes.txt", size: 4, mediaType: "text/plain",
    published: false, createdAt: new Date().toISOString(), sha256: "0".repeat(64) }, "local-owner", null, "notes");
  store.db.prepare("INSERT INTO run_artifact_inputs (run_id, artifact_id) VALUES (?, ?)").run(run.id, upload);
  const detached = randomUUID();
  store.tools.recordUpload({ id: detached, runId: null, groupId: null, name: "detached.txt", size: 4, mediaType: "text/plain",
    published: false, createdAt: new Date().toISOString(), sha256: "1".repeat(64) }, "local-owner", null, "detached");

  const listed = await admin.listBotArtifacts(bot.id);
  assert.deepEqual(new Set(listed.map(({ id }) => id)), new Set([produced, upload]));
  assert.deepEqual(await admin.listBotArtifacts(other.id), []);

  const guestUser = await admin.createUser("Guest");
  const registration = await admin.createApplication("Guest app", ["bots"]);
  const guest = new HyperbotClient(base, await admin.issueAppCredential(registration.id, guestUser.id));
  await assert.rejects(guest.listBotArtifacts(bot.id), { status: 404 });
  await assert.rejects(admin.listBotArtifacts(randomUUID()), { status: 404 });
});
