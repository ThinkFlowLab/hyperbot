import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { localAdmin } from "../packages/persistence/dist/access.js";
import { FeatureSwitches } from "../packages/persistence/dist/features.js";
import { Store } from "../packages/persistence/dist/store.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { testDirectory } from "./support/process.mjs";

async function open(store, resumable = true) {
  const token = randomUUID();
  const api = createApi({ store, token, memories: store, logger: false, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: {
      async execute({ runId, tools, input }) {
        const ids = tools?.find(t => t.name === "delegate")?.parameters.properties.bot_id.enum;
        if (input === "check" && ids) {
          const bot_id = ids.includes("auto-statistics") ? "auto-statistics" : ids.find(id => !id.startsWith("auto-"));
          return { protocol: 1, runId, continuation: "handoff", tools: [{
            name: "delegate", callId: "call", interruptId: "call",
            parameters: { bot_id, instruction: "calculate", summary: "review", artifact_ids: [] },
          }] };
        }
        return { protocol: 1, runId, output: ids ? "direct" : "verified" };
      },
      ...(resumable && { async resume(runId) { return { protocol: 1, runId, output: "unavailable" }; } }),
    } });
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const ask = async (group, home, input, key = randomUUID()) => {
    const { runs: [run] } = await client.postGroupMessage(group.id, { input, mentionedBotIds: [home.id] }, key);
    const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(8000));
    assert.equal(final.state, "succeeded", final.error);
    return client.groupRunContext(group.id, run.id);
  };
  return { client, ask, close: () => api.close() };
}

test("automatic delegation resolves one persistent Bot on demand across sessions and restart", async t => {
  const path = join(await testDirectory(t, "auto-team-"), "test.sqlite");
  let store = new Store(path);
  const home = store.createBot("Home", "Answer");
  const unrelated = store.createBot("Statistics", "Private");
  const team = () => store.createAutomaticTeam("Owner", home.id, randomUUID(), localAdmin);
  const first = team();
  const second = team();
  let api = await open(store);
  t.after(() => api.close());
  const simple = await api.ask(first, home, "hello");
  assert.equal(simple.reply.text, "direct");
  assert.equal((await api.client.listBots()).length, 2);
  const key = randomUUID();
  const [a, b] = await Promise.all([api.ask(first, home, "check", key), api.ask(second, home, "check")]);
  assert.equal(a.runs.length, 2);
  const child = a.runs.find(r => r.parentRunId);
  assert.notEqual(child.botId, unrelated.id);
  assert.equal(b.runs.find(r => r.parentRunId).botId, child.botId);
  assert.equal((await api.client.listBots()).length, 3);
  assert.equal(a.reply.text, "verified");
  assert.equal((await api.ask(first, home, "check", key)).runs[1].id, child.id);
  await api.close();
  store = new Store(path);
  api = await open(store);
  assert.equal((await api.ask(team(), home, "check")).runs[1].botId, child.botId);
  assert.equal((await api.ask(first, home, "check")).runs[1].botId, child.botId);
  store.removeGroupMember(first.id, "bot", child.botId);
  assert(!store.groups.hasMember(first.id, "bot", child.botId));
  assert.equal((await api.client.listBots()).length, 3);
});

test("policy refusal and ordinary groups never create teammates", async t => {
  const store = new Store(":memory:", undefined, undefined, { handoffPolicy: { allows: () => false } });
  const home = store.createBot("Home", "Answer");
  const group = store.createAutomaticTeam("Owner", home.id, "key", localAdmin);
  const api = await open(store);
  t.after(() => api.close());
  assert.equal((await api.ask(group, home, "check")).runs.length, 1);
  const room = await api.client.createGroup("Ordinary");
  await api.client.addGroupMember(room.id, "bot", home.id);
  assert.equal((await api.ask(room, home, "check")).runs.length, 1);
  assert.equal((await api.client.listBots()).length, 1);
  assert.equal(store.groups.botIds(group.id).length, 1);
});

test("creation is owner-only and respects profile switches", () => {
  for (const disabled of ["", "bot-creation", "bot-handoff", "group-chat"]) {
    const store = new Store(":memory:", new FeatureSwitches(disabled));
    try {
      const home = store.createBot("Home", "Answer");
      const create = principal => store.createAutomaticTeam("Room", home.id, "key", principal);
      assert.equal(create({ ...localAdmin, appId: "other" }), undefined);
      assert.equal(create({ ...localAdmin, scopes: ["groups"] }), undefined);
      assert.equal(create({ ...localAdmin, userId: "other" }), undefined);
      if (disabled) assert.equal(create(localAdmin), undefined);
      else {
        assert.equal(create(localAdmin).id, create(localAdmin).id);
        assert.equal(store.createAutomaticTeam("Changed", home.id, "key", localAdmin), "conflict");
      }
    } finally { store.close(); }
  }
});

test("SDK opens an idempotent Home-only team and reads real recipients after handoff", async t => {
  const store = new Store(":memory:");
  const home = store.createBot("Home", "Answer");
  const api = await open(store);
  t.after(() => api.close());
  const { client } = api;
  assert((await client.capabilities()).features.includes("automatic-teams"));
  const create = (name = "Home", id = home.id, key = "generation-1") => client.createAutomaticTeam(name, id, key);
  const team = await create();
  assert.equal((await create()).id, team.id);
  await assert.rejects(create("Changed"), /409|idempotency_conflict/);
  await assert.rejects(create("Home", "unknown", "bad"), /404|bot_not_found/);
  await assert.rejects(create("Home", home.id, "invalid key"), /400|invalid_automatic_team/);
  await assert.rejects(client.addGroupMember(team.id, "bot", home.id), /403|automatic_team_managed/);
  await assert.rejects(client.addGroupMember(team.id, "user", "guest"), /403|automatic_team_managed/);
  await assert.rejects(client.removeGroupMember(team.id, "bot", home.id), /409|cannot_remove_home/);
  const members = async () => (await client.listGroupMembers(team.id)).map(m => m.id).sort();
  const initial = [team.ownerId, home.id];
  assert.deepEqual(await members(), initial.sort());
  const child = (await api.ask(team, home, "check")).runs.find(r => r.parentRunId);
  assert.deepEqual(await members(), [...initial, child.botId].sort());
  await client.removeGroupMember(team.id, "bot", child.botId);
  assert.deepEqual(await members(), initial);
});

test("disabled creation hides and rejects automatic teams", async t => {
  const store = new Store(":memory:", new FeatureSwitches("bot-creation"));
  const home = store.createBot("Home", "Answer");
  const { client, close } = await open(store);
  t.after(close);
  assert(!(await client.capabilities()).features.includes("automatic-teams"));
  await assert.rejects(client.createAutomaticTeam("Owner", home.id, "key"), /403|automatic_team_unavailable/);
});

test("a runtime without tool continuation cannot advertise or provision automatic teams", async t => {
  const store = new Store(":memory:");
  const home = store.createBot("Home", "Answer");
  const { client, close } = await open(store, false);
  t.after(close);
  assert(!(await client.capabilities()).features.includes("automatic-teams"));
  await assert.rejects(client.createAutomaticTeam("Owner", home.id, "key"), /403|automatic_team_unavailable/);
  assert.deepEqual(await client.listGroups(), []);
});
