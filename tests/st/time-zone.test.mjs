import assert from "node:assert/strict";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { locationPlugin } from "../../packages/execution/dist/location.js";

test("the owner controls a separate time zone per application and Bot", async t => {
  const store = new Store(":memory:");
  const token = "test-private-zone-key";
  const app = createApi({ store, token, runtime: {}, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(base, token);
  const user = await admin.createUser("Owner");
  const client = async (id, name) => new HyperbotClient(base,
    await admin.issueAppCredential((await admin.createApplication(name, ["bots"])).id, id));
  const owner = await client(user.id, "Chat");
  const other = await client(user.id, "Other");
  const peer = await client((await admin.createUser("Peer")).id, "Peer app");
  const { id } = await owner.createBot("Analyst", "Assist.");
  assert.equal(await owner.botTimeZone(id), null);
  await owner.setBotTimeZone(id, "Asia/Shanghai");
  for (const zone of ["", "Mars/Olympus", "+08:00", "x".repeat(65), 42]) {
    await assert.rejects(owner.setBotTimeZone(id, zone), { status: 400, code: "invalid_time_zone" });
  }
  assert.equal(await other.botTimeZone(id), null);
  assert.equal(await owner.botTimeZone((await owner.createBot("Peer", "Help.")).id), null);
  for (const request of [() => peer.botTimeZone(id), () => peer.setBotTimeZone(id, "UTC"), () => peer.setBotTimeZone(id, null)]) {
    await assert.rejects(request, { status: 404, code: "bot_not_found" });
  }
  assert.equal(await owner.botTimeZone(id), "Asia/Shanghai");
  await owner.setBotTimeZone(id, null);
  assert.equal(await owner.botTimeZone(id), null);
});

test("local time follows DST, stays private and rechecks access before execution", async t => {
  const owner = { botId: "bot", userId: "owner", conversationId: "chat", appId: "one", runId: "run" };
  let provider, current = owner, zone = "America/New_York";
  const store = { ownsBot: (_, user) => user === "owner", isTeamDraft: () => false,
    access: { isHuman: () => true }, toolScope: () => current, location: () => null,
    timeZone: (_, app, bot) => app === "one" && bot === "bot" ? zone : null };
  locationPlugin.activate({ require: () => store, contribute: (_, value) => { provider = value; } });
  const [offer] = provider.definitions(owner);
  const read = async () => JSON.parse((await provider.execute(offer, {}, { runId: "run", signal: t.signal })).content);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-08T06:59:59Z") });
  assert.equal((await read()).local, "2026-03-08 01:59:59");
  t.mock.timers.tick(1000);
  current = { ...owner, triggerSource: "schedule", conversationId: null };
  assert.deepEqual(await read(), { utc: "2026-03-08T07:00:00.000Z", timeZone: zone, local: "2026-03-08 03:00:00" });
  for (const patch of [{ groupId: "room" }, { triggerSource: "webhook" }, { hostExecution: {} },
    { appId: "two" }, { userId: "peer" }, { botId: "other" }]) {
    current = { ...owner, ...patch };
    assert.deepEqual(provider.definitions(current), []);
    assert.deepEqual(await read(), { status: "unavailable" });
  }
  current = owner;
  zone = null;
  assert.deepEqual(await read(), { status: "unavailable" });
});
