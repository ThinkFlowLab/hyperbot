import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { groupServices, KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { defaultGroupRouterPlugin } from "../../packages/persistence/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { visibleReferences } from "../../packages/persistence/dist/visible-references.js";
import { createApi } from "../../packages/http/dist/api.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

async function setup(t, policy) {
  const host = await activatePlugins([defaultGroupRouterPlugin]);
  const store = new Store(":memory:", undefined, undefined, {
    messageRouter: host.require(groupServices.router), handoffPolicy: policy,
  });
  const home = store.createBot("Home", "Coordinate");
  const team = store.createAutomaticTeam("Owner", home.id, randomUUID(), localAdmin);
  t.after(() => host.close());
  return { store, home, team };
}

test("automatic Home prose never creates a confirmed assignment or a child run", async t => {
  const { store, home, team } = await setup(t);
  t.after(() => store.close());
  for (const text of [
    "计算结果如下。\n@文物展陈保护顾问 请对本方案做一次独立专业复核。",
    "＠审计师，请核算余额。", "已派单给照明复核员。", "已安排队友进行复核。", "队友已接单。",
    "I have delegated this to the reviewer.", "The task has been assigned to a specialist.",
  ]) {
    store.postGroup(team.id, "Review this plan", [home.id], null, randomUUID(), localAdmin);
    const r = store.claim();
    store.appendRunOutput(r, text.slice(0, 3));
    store.appendRunOutput(r, text.slice(3));
    assert.equal(store.getRun(r.id).outputPreview, text);
    store.finish(r.id, "succeeded", text, null);
    store.releaseRunLease(r);
    assert.equal(store.groups.replyForRun(team.id, r.id)?.text, text);
    assert.equal(store.getRun(r.id).childRunId, null);
    assert.equal(store.groupChatPage(team.id).coordinatorBotId, home.id);
    assert.equal(store.claim(), undefined);
  }
  assert.ok(store.groupChatPage(team.id).runs.every(({ run }) => !run.childRunId && !run.teamProgress));
});

test("examples, status denials and ordinary replies stay visible", async t => {
  const { store, home, team } = await setup(t);
  t.after(() => store.close());
  for (const text of ["43", "未派单，也没有队友接单。", "我没有实际派工。", "I have not delegated this.",
    "This is user@example.org", "Use `@Analyst please check`.", "“@编辑 请核对”是一个例子。",
    "> @Analyst review this", "The reviewer was assigned to the project in 1962.", "@media screen { color: blue; }"]) {
    store.postGroup(team.id, "Explain", [home.id], null, randomUUID(), localAdmin);
    const r = store.claim();
    store.finish(r.id, "succeeded", text, null);
    store.releaseRunLease(r);
    assert.equal(store.groups.replyForRun(team.id, r.id)?.text, text);
  }
});

test("staging and denial cannot establish assignment through the SDK", async t => {
  const { store, home, team } = await setup(t, { allows: () => false });
  const token = randomUUID();
  const role = { name: "Analyst", instructions: "Check totals", description: "Audit totals", capabilities: ["audit"] };
  const proposal = (runId, name, parameters) => ({ protocol: 1, runId, continuation: name,
    tools: [{ name, parameters, callId: name, interruptId: name }] });
  const api = createApi({ store, token, memories: store, logger: false, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: {
      async execute({runId}) { return proposal(runId, "ensure_bot", {role}); },
      async resume(runId, step) {
        if (step === "ensure_bot") return proposal(runId, "delegate", {
          bot_id: "new", instruction: "Audit", summary: "Check", project: "Exhibit", artifact_ids: [],
        });
        return { protocol: 1, runId, output: "I delegated this to an analyst." };
      },
    } });
  t.after(() => api.close());
  const client = new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}), token);
  const key = randomUUID();
  const send = () => client.postGroupMessage(team.id, {input: "Audit", mentionedBotIds: [home.id]}, key);
  const {runs:[r]} = await send();
  const result = await client.waitForRun(r.id, undefined, AbortSignal.timeout(8000));
  assert.equal(result.error, "handoff_invalid");
  assert.equal((await send()).runs[0].id, r.id);
  const ctx = await client.groupRunContext(team.id, r.id);
  assert.equal(ctx.runs.length, 1);
  assert.ok(!ctx.reply);
  assert.equal((await client.listBots()).length, 1);
});

test("the saved work decision applies to one attempt and stops silent substitution", async t => {
  const {store, home, team} = await setup(t);
  t.after(() => store.close());
  for (const mode of ["delegate", "direct"]) {
    store.postGroup(team.id, "Review", [home.id], null, randomUUID(), localAdmin);
    const r = store.claim();
    const key = `pa:${r.botId}:${store.nativeAgentSessionId(r)}:hyperbot_room`;
    store.agentStateOperation(r, {operation:"put", key, data:{encoding:"text", data:mode}});
    store.appendRunOutput(r, "Plain text");
    assert.equal(!!store.getRun(r.id).outputPreview, mode === "direct");
    store.finish(r.id, "succeeded", "Plain text", null);
    store.releaseRunLease(r);
    assert.equal(store.getRun(r.id).state, mode === "direct" ? "succeeded" : "failed");
  }
  assert.equal(store.claim(), undefined);
});

test("owner replies hide only verified peer receipts across chunk boundaries", async t => {
  const {store, home, team} = await setup(t);
  t.after(() => store.close());
  const receipt = randomUUID(), prefix = receipt.slice(0,8), userCode = randomUUID();
  for (const cut of [1, 7, 8, 20, 36, null]) {
    store.postGroup(team.id, "Report progress", [home.id], null, randomUUID(), localAdmin);
    const run = store.claim();
    const id = randomUUID();
    store.db.prepare(`INSERT INTO tool_calls (id,run_id,continuation,interrupt_id,model_call_id,name,version,
      parameters,status,content,binding,attempt,effect) VALUES (?,?,'pause',?,?,'send_bot_message','1',
      '{}','complete',?,'peer:send',?,'handoff')`).run(id, run.id, id, id, JSON.stringify({receipt}), run.attempt??0);
    if (cut === null) {
      const other = prefix + randomUUID().slice(8);
      store.db.prepare(`INSERT INTO tool_calls (id,run_id,continuation,interrupt_id,model_call_id,name,version,
        parameters,status,content,binding,attempt,effect) VALUES (?,?,'second',?,?,'read_bot_reply','1',
        '{}','complete',?,'peer:reply',?,'read')`).run(randomUUID(), run.id, randomUUID(), randomUUID(),
        JSON.stringify({receipt:other}), run.attempt??0);
      store.finish(run.id, "succeeded", prefix + " " + other, null);
      store.releaseRunLease(run);
      assert.equal(store.getRun(run.id).output, prefix + " …");
      continue;
    }
    store.appendRunOutput(run, "Queued " + receipt.slice(0, cut));
    assert.ok(!store.getRun(run.id).outputPreview?.includes(prefix));
    store.appendRunOutput(run, receipt.slice(cut));
    assert.ok(!store.getRun(run.id).outputPreview?.includes(prefix));
    const similar = prefix + "-catalog";
    const text = "Queued " + receipt + " (" + prefix.toUpperCase() + ") " + userCode
      + " " + receipt.toUpperCase() + " " + similar + " x" + prefix;
    store.finish(run.id, "succeeded", text, null);
    store.releaseRunLease(run);
    const answer = "Queued … (…) " + userCode + " … " + similar + " x" + prefix;
    assert.equal(store.getRun(run.id).output, answer);
    assert.equal(store.groups.replyForRun(team.id,run.id).text, answer);
    assert.equal(JSON.parse(store.db.prepare("SELECT content FROM tool_calls WHERE id=?").get(id).content).receipt, receipt);
  }
});

test("the ledger supplies literal reference values and their display aliases", () => {
  const receipt = "opaqueKey42";
  const alias = receipt.slice(0, 8);
  const control = randomUUID();
  const refs = new Set([receipt]);
  const answer = "回执（" + receipt + "） " + alias + " " + control;
  assert.equal(visibleReferences(answer, "", refs), "回执（…） … " + control);
  assert.equal(visibleReferences(answer, receipt, refs), answer);
  assert.equal(visibleReferences(answer, "", new Set()), answer);
  for (let split = 0; split < receipt.length; split++) {
    assert.equal(visibleReferences(receipt.slice(split), "", refs, "Queued " + receipt.slice(0, split)), "");
  }
  refs.add(alias + "Other");
  assert.equal(visibleReferences(answer, "", refs), "回执（…） " + alias + " " + control);
});
