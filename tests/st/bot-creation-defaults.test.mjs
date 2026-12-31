import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApi } from "../../packages/http/dist/api.js";
import { defaultBotInstructions } from "../../packages/contracts/dist/index.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

const adminToken = "bot-creation-defaults-owner-token";

async function serve(t) {
  const store = new Store(":memory:");
  const app = createApi({ store, token: adminToken, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { execute: async () => assert.fail("Creating a Bot must not call a model") } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const post = (body, key) => fetch(base + "/v1/bots", { method: "POST",
    headers: { authorization: "Bearer " + adminToken, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    body: JSON.stringify(body) });
  return { base, post, admin: new HyperbotClient(base, adminToken) };
}

test("#744 POST /v1/bots accepts a name without instructions and stores the canonical default", async (t) => {
  const { post, admin } = await serve(t);
  for (const body of [{ name: "Named only" }, { name: "Blank", instructions: "" }, { name: "Spaces", instructions: "   " },
    { name: "Null", instructions: null }]) {
    const response = await post(body);
    assert.equal(response.status, 201, JSON.stringify(body));
    const bot = await response.json();
    assert.equal(bot.name, body.name);
    assert.equal(bot.instructions, defaultBotInstructions);
    assert.equal((await admin.getBot(bot.id)).instructions, defaultBotInstructions);
  }
  const explicit = await post({ name: "Explicit", instructions: "  Keep my wording.  " });
  assert.equal(explicit.status, 201);
  assert.equal((await explicit.json()).instructions, "Keep my wording.");

  const viaSdk = await admin.createBot("SDK without instructions");
  assert.equal(viaSdk.instructions, defaultBotInstructions);
  const sdkBlank = await admin.createBot("SDK blank", "");
  assert.equal(sdkBlank.instructions, defaultBotInstructions);
  const sdkExplicit = await admin.createBot("SDK explicit", "Answer in French.");
  assert.equal(sdkExplicit.instructions, "Answer in French.");
});

test("#744 omitted and default instructions share one idempotent Bot creation", async (t) => {
  const { post, admin } = await serve(t);
  const key = randomUUID();
  const first = await post({ name: "Scout" }, key);
  assert.equal(first.status, 201);
  const created = await first.json();
  assert.equal(created.instructions, defaultBotInstructions);
  for (const body of [{ name: "Scout" }, { name: "Scout", instructions: defaultBotInstructions }, { name: "Scout", instructions: "  " }]) {
    const replay = await post(body, key);
    assert.equal(replay.status, 200, JSON.stringify(body));
    assert.equal((await replay.json()).id, created.id);
  }
  const sdkReplay = await admin.createBot("Scout", undefined, { idempotencyKey: key });
  assert.equal(sdkReplay.id, created.id);
  const conflict = await post({ name: "Scout", instructions: "Different instructions." }, key);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "idempotency_conflict");
  assert.equal((await admin.listBots()).filter(({ name }) => name === "Scout").length, 1);
});

test("#744 invalid creation values still return invalid_bot", async (t) => {
  const { post, admin } = await serve(t);
  for (const body of [{}, { name: "" }, { name: "   " }, { name: 5 }, { instructions: "Only instructions" },
    { name: "Bad", instructions: 42 }, { name: "Bad", instructions: ["a"] }, { name: "Bad", instructions: { text: "a" } },
    { name: "Bad", instructions: true }, { name: "Bad", instructions: "x".repeat(4_001) }, { name: "x".repeat(101) },
    { name: "Bad", avatar: "not-an-image" }]) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal((await response.json()).error, "invalid_bot", JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await admin.listBots()).length, 0);
  // Updating a profile still requires non-empty instructions.
  const bot = await admin.createBot("Keeper");
  await assert.rejects(admin.updateBot(bot.id, { instructions: " ", expectedVersion: bot.profileVersion }), { status: 400 });
  assert.equal((await admin.getBot(bot.id)).instructions, defaultBotInstructions);
});

test("an omitted built-in tool list replays across catalog changes without modifying grants", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { localAdmin } = await import("../../packages/persistence/dist/access.js");
  const create = (names, implicit, key = "replay") => store.createBotOnce("Guide", "Help", localAdmin, null,
    names, key, true, undefined, undefined, true, implicit);
  const { bot } = create(["original"], true);
  assert.deepEqual(create(["replacement"], true), { bot, created: false });
  assert.deepEqual([...store.tools.enabled(bot.id)], ["original"]);
  assert.equal(create(["replacement"], false), "conflict");
  assert.equal(create([], false), "conflict");
  const legacy = create(["original"], false, "legacy");
  assert.equal(create(["original"], true, "legacy").bot.id, legacy.bot.id);
  assert.equal(create(["replacement"], true, "legacy"), "conflict");
});
