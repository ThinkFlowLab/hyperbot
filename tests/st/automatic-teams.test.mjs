import { seedEmptyRelease } from "../support/release-db.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { testDirectory } from "../support/process.mjs";

const role = { name: "陶瓷修复师", instructions: "评估釉面并比较修复工艺。", description: "陶瓷保护与修复",
  capabilities: ["釉面检测", "修复工艺"], required_tools: ["get_utc_time", "save_text_artifact", "sandbox_bash"] };

function call(runId, name, parameters) {
  return { protocol: 1, runId, continuation: name, tools: [{ name, callId: name, interruptId: name, parameters }] };
}

async function open(store, resumable = true, observe = () => {}) {
  const token = randomUUID();
  const api = createApi({ store, token, memories: store, logger: false, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: {
      async execute(request) {
        observe(request);
        const { runId, tools, input } = request;
        const ids = tools?.find(t => t.name === "delegate")?.parameters.properties.bot_id.enum;
        if (input.startsWith("role:") && ids) {
          const [, name, purpose, project] = input.split(":");
          return call(runId, "delegate", {bot_id:"new", project, instruction:purpose, summary:"internal-only",
            role:{name, description:purpose, instructions:"Work on " + purpose,
              capabilities:["analysis", "reporting"]}, artifact_ids:[]});
        }
        if (input.startsWith("project:") && ids) {
          const [, project, instruction] = input.split(":");
          const bot_id = ids[0];
          return call(runId, "delegate", {bot_id, project, ...(bot_id === "new" && {role}),
            instruction, summary: "internal-only", artifact_ids: []});
        }
        if (input === "stage" && ids) return call(runId, "search_bots", {query: "釉面"});
        if (input === "duplicate" && ids) return call(runId, "delegate", {bot_id:"new", project:"museum",
          role:{ ...role, name:"另一名称", capabilities:[...role.capabilities].reverse() },
          instruction:"verify", summary:"brief", artifact_ids:[]});
        if (input === "check" && ids) {
          const bot_id = ids.find(id => id !== "new") ?? "new";
          return { protocol: 1, runId, continuation: "handoff", tools: [{
            name: "delegate", callId: "call", interruptId: "call",
            parameters: { bot_id, project:"museum", ...(bot_id === "new" && { role }), instruction: "calculate", summary: "review", artifact_ids: [] },
          }] };
        }
        return { protocol: 1, runId, output: ids ? "direct" : "verified" };
      },
      ...(resumable && { async resume(runId, step, [result]) {
        if (step === "search_bots") {
          assert(Array.isArray(JSON.parse(result.content)));
          return call(runId, "ensure_bot", {role});
        }
        if (step === "ensure_bot") return call(runId, "delegate", {
          bot_id: JSON.parse(result.content).bot_id, project:"museum", instruction: "repair", summary: "brief", artifact_ids: [],
        });
        return { protocol: 1, runId, output: "unavailable" };
      } }),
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

async function assertHandoffDenied({ client }, group, home, input) {
  const { runs: [run] } = await client.postGroupMessage(group.id, { input, mentionedBotIds: [home.id] }, randomUUID());
  const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(8000));
  assert.equal(final.state, "failed");
  assert.equal(final.error, "handoff_invalid");
  const context = await client.groupRunContext(group.id, run.id);
  assert.equal(context.runs.length, 1);
  assert.ok(!context.reply);
}

test("automatic delegation resolves one persistent Bot on demand across sessions and restart", async t => {
  const path = join(await testDirectory(t, "auto-team-"), "test.sqlite");
  let store = new Store(path);
  const home = store.createBot("Home", "Answer");
  store.tools.setEnabled(home.id, "get_utc_time", true);
  const unrelated = store.createBot(role.name, "Private");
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
  assert.equal(store.getBot(child.botId).instructions, role.instructions);
  assert.deepEqual([...store.tools.enabled(child.botId)], ["get_utc_time"]);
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
  await assertHandoffDenied(api, group, home, "check");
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

test("search and ensure stage a novel role, with role reuse and removal respected", async t => {
  const store = new Store(":memory:");
  const home = store.createBot("Home", "Answer");
  const api = await open(store);
  t.after(() => api.close());
  const group = await api.client.createAutomaticTeam("Owner", home.id, randomUUID());
  const first = (await api.ask(group, home, "stage")).runs[1];
  assert.ok(first);
  assert.equal((await api.ask(group, home, "stage")).runs[1].botId, first.botId);
  assert.equal((await api.ask(group, home, "duplicate")).runs[1].botId, first.botId);
  await api.client.removeGroupMember(group.id, "bot", first.botId);
  await assertHandoffDenied(api, group, home, "duplicate");
  assert.equal((await api.client.listBots()).length, 2);
});

test("v90 managed identities remain eligible without adopting unrelated Bots", async t => {
  const path = join(await testDirectory(t, "roles-"), "upgrade.sqlite");
  seedEmptyRelease(path);
  let store = new Store(path);
  const home = store.createBot("Home", "Answer");
  const old = store.createBot("Preservation", "Conserve");
  store.db.run("INSERT INTO automatic_teammates VALUES (?, ?, ?, ?)", localAdmin.userId, home.id, "legacy", old.id);
  store.db.exec("DROP TABLE managed_roles; PRAGMA user_version=90");
  store.close();
  store = new Store(path);
  const api = await open(store);
  t.after(() => api.close());
  const group = await api.client.createAutomaticTeam("Owner", home.id, randomUUID());
  assert.equal((await api.ask(group, home, "check")).runs[1].botId, old.id);
  assert.equal((await api.client.listBots()).length, 2);
});

test("one managed Bot resumes a project after switching, restart and replay, with isolated native session IDs", async t => {
  const path = join(await testDirectory(t, "project-"), "projects.sqlite");
  let store = new Store(path);
  const home = store.createBot("Home", "Answer");
  const requests = new Map();
  const start = () => open(store, true, request => requests.set(request.runId, request));
  let api = await start();
  t.after(() => api.close());
  const team = () => api.client.createAutomaticTeam("Owner", home.id, randomUUID());
  const group = await team();
  const ask = async (target, topic, key = randomUUID()) => {
    const { runs } = await api.ask(target, home, "project:" + topic, key);
    const child = runs.find(r => r.parentRunId);
    assert.ok(child);
    const request = requests.get(child.id);
    // Exercise the same native request binding used by the persistent Worker.
    const run = store.getRun(child.id);
    const { execution_id: leaseId } = store.db.get("SELECT execution_id FROM context_snapshots WHERE run_id = ?", child.id);
    store.rememberNativeRequest({...run, leaseId}, {request, toolBindings:{}});
    return { id: child.id, bot: child.botId, session: store.nativeAgentSessionId(run), history: request.history };
  };
  const key = randomUUID();
  const a = await ask(group, "Gallery A:first", key);
  assert.deepEqual(a.history, []);
  assert.deepEqual(await ask(group, "Gallery A:first", key), a);
  const b = await ask(group, "Gallery B:second");
  assert.equal(a.bot, b.bot);
  assert.notEqual(a.session, b.session);
  assert.deepEqual(b.history, []);
  await api.close();
  store = new Store(path);
  api = await start();
  const next = await ask(group, "  GALLERY   a :third");
  assert.equal(next.session, a.session);
  assert.deepEqual(next.history, [{input:"first",output:"verified"}]);
  const reset = await ask(await team(), "Gallery A:fourth");
  assert.equal(reset.bot, a.bot);
  assert.notEqual(reset.session, a.session);
  assert.deepEqual(reset.history, []);
  assert.equal(store.db.get("SELECT count(*) AS n FROM project_turns").n, 4);
  assert.equal(store.db.get("PRAGMA foreign_key_check"), undefined);
});

test("v91 upgrade preserves session IDs and references for prior native turns", async t => {
  const path = join(await testDirectory(t, "session-upgrade-"), "old.sqlite");
  seedEmptyRelease(path);
  let store = new Store(path);
  const home = store.createBot("Home", "Answer");
  const api = await open(store);
  const group = await api.client.createAutomaticTeam("Owner", home.id, randomUUID());
  const [run] = (await api.ask(group, home, "hello")).runs;
  store.db.exec(`PRAGMA foreign_keys=OFF;
    DROP TABLE project_turns;
    DROP TABLE bot_sessions;
    CREATE TABLE bot_sessions (id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
      bot_id TEXT NOT NULL REFERENCES bots(id), UNIQUE (conversation_id, bot_id)) STRICT;
    PRAGMA foreign_keys=ON;
    PRAGMA user_version=91;`);
  store.db.run("INSERT INTO bot_sessions VALUES (?, ?, ?)", "original", group.id, home.id);
  store.db.run("INSERT INTO agent_requests(run_id,attempt,body,session_id) VALUES (?,0,'{}','original')",run.id);
  await api.close();
  store = new Store(path);
  t.after(() => store.close());
  assert.equal(store.nativeAgentSessionId(run), "original");
  assert.equal(store.db.get("PRAGMA foreign_key_check"), undefined);
  assert.equal(store.db.get("PRAGMA foreign_keys").foreign_keys, 1);
});

test("shared generic skills and project names cannot merge different occupations", async t => {
  const store = new Store(":memory:");
  const home = store.createBot("Home", "Answer");
  const history = new Map();
  const api = await open(store, true, req => history.set(req.runId, req.history));
  t.after(() => api.close());
  const group = await api.client.createAutomaticTeam("Owner", home.id, randomUUID());
  const ask = async role => (await api.ask(group, home, "role:" + role + ":Annual report")).runs[1];
  const a = await ask("Archivist:Museum collections");
  const b = await ask("Analyst:Maritime traffic");
  const c = await ask("Analyst:Weather forecasts");
  assert.equal(new Set([a.botId, b.botId, c.botId]).size, 3);
  assert.deepEqual(history.get(b.id), []);
  assert.deepEqual(history.get(c.id), []);
  assert.equal((await ask(" ARCHIVIST :museum   collections")).botId, a.botId);
  assert.equal((await ask("Marine analyst:Maritime traffic")).botId, b.botId);
  assert.equal((await api.client.listBots()).length, 4);
});

test("concurrent groups share a role, isolate sessions and replay duplicate submissions once", async t => {
  const store = new Store(":memory:");
  const home = store.createBot("Home", "Answer");
  const api = await open(store);
  t.after(() => api.close());
  const calls = Array.from({length: 12}, async () => {
    const group = await api.client.createAutomaticTeam("Owner", home.id, randomUUID());
    const key = randomUUID();
    const send = () => api.ask(group, home, "role:Archivist:Museum:Restoration", key);
    const [first, replay] = await Promise.all([send(), send()]);
    assert.equal(first.runs[1].id, replay.runs[1].id);
    return first.runs[1].botId;
  });
  assert.equal(new Set(await Promise.all(calls)).size, 1);
  assert.equal(store.db.get("SELECT count(DISTINCT session_id) AS n FROM project_turns").n, 12);
  assert.equal(store.db.get("SELECT count(*) AS n FROM runs").n, 24);
  assert.equal(store.db.get("PRAGMA foreign_key_check"), undefined);
});

test("owner can reopen an approved Home delivery by name only in the original automatic group", async t => {
  const path = join(await testDirectory(t, "home-files-"), "db.sqlite");
  let store = new Store(path);
  t.after(() => store.close());
  const home = store.createBot("Reader", "Verify any referenced documents.");
  const group = () => store.createAutomaticTeam("Owner", home.id, randomUUID(), localAdmin);
  const a = group(), b = group();
  const post = (room, input) => store.postGroup(room.id, input, [home.id], null, randomUUID(), localAdmin).dispatch.runs[0];
  const refs = run => store.authorizedConversationUploads(run.id).map(file => file.id);
  const source = post(a, "Create two files");
  assert.equal(store.claim().id, source.id);
  const add = (name, approved = true) => {
    const id = randomUUID();
    store.tools.registerArtifact({id, name, size: 12, runId: source.id, groupId: a.id,
      mediaType: "text/plain", published: false, createdAt: new Date().toISOString()});
    if (approved) {
      store.db.prepare(`INSERT INTO tool_calls (id,run_id,continuation,interrupt_id,model_call_id,name,version,parameters,status,attempt)
        VALUES (?,?,'pause',?,?,'writer','1','{}','complete',?)`).run(id,source.id,id,id,source.attempt??0);
      store.db.prepare(`INSERT INTO action_requests(id,kind,status,expires_at,resolved_by)
        VALUES (?,'approval','approved',1,?)`).run(id, localAdmin.userId);
    }
    return id;
  };
  const id = add("report.txt");
  add("unrelated.csv");
  add("scratch.txt",false);
  const early = post(a,"report.txt");
  store.finish(source.id, "succeeded", "Ready", null);
  const next = post(a,"Open report.txt and scratch.txt");
  assert.deepEqual(refs(next),[id]);
  assert.deepEqual(refs(early),[]);
  assert.deepEqual(refs(post(a,"What about it?")),[]);
  assert.deepEqual(refs(post(a,"old-report.txt or report.txt.zip")),[]);
  assert.deepEqual(refs(post(a,"打开report.txt。")),[id]);
  assert.deepEqual(refs(post(b,"report.txt")),[]);
  assert.deepEqual(store.authorizedInputArtifacts(next.id),[]);
  assert.equal(store.tools.artifact(id).published,false);
  store.close();
  store = new Store(path, new FeatureSwitches("context-history"));
  assert.deepEqual(refs(next),[]);
  store.close();
  store = new Store(path);
  assert.deepEqual(refs(next),[id]);
  store.db.prepare("UPDATE action_requests SET resolved_by=NULL WHERE id=?").run(id);
  assert.deepEqual(refs(next),[]);
});

test("delivery status keeps teammate routing identifiers private in the original group", async t => {
  const path = join(await testDirectory(t, "delivery-author-"), "test.sqlite");
  const original = new Store(path);
  const home = original.createBot("Home", "Answer");
  const team = original.createAutomaticTeam("Owner", home.id, randomUUID(), localAdmin);
  const api = await open(original);
  let delivery;
  try {
    delivery = await api.ask(team, home, "check");
  } finally { await api.close(); }
  const author = delivery.runs.find(r => r.parentRunId).botId;
  const store = new Store(path);
  t.after(() => store.close());
  const other = store.createAutomaticTeam("Owner", home.id, randomUUID(), localAdmin);
  const code = randomUUID();
  const status = role.name + " (" + author + ") " + delivery.reply.id + " " + code;
  const report = (group, input, expected, withheld) => {
    store.postGroup(group.id, input, [home.id], null, randomUUID(), localAdmin);
    const run = store.claim();
    store.appendRunOutput(run, role.name + " (" + author.slice(0, 7));
    store.appendRunOutput(run, author.slice(7) + ")");
    assert.equal(!!store.getRun(run.id).outputPreview?.includes(author), !withheld);
    store.finish(run.id, "succeeded", status, null);
    store.releaseRunLease(run);
    assert.equal(store.getRun(run.id).output, expected);
    assert.equal(store.groups.replyForRun(group.id, run.id).text, expected);
  };
  report(team, "Who delivered?", role.name + " (…) … " + code, true);
  report(team, "Repeat " + author, role.name + " (" + author + ") … " + code, false);
  report(other, "Check these labels", status, false);
  assert.equal(store.getBot(author).name, role.name);
  assert.equal(store.groups.replyForRun(team.id, delivery.runs.find(r => r.parentRunId).id).id, delivery.reply.id);
});
