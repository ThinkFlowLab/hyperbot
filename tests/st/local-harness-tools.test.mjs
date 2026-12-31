import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { harnessHost } from "../support/local-harness.mjs";
import { installMcp } from "../support/harness-mcp.mjs";

const wait = (c, run) => c.waitForRun(run.id, undefined, AbortSignal.timeout(12000));
async function pending(c, run) {
  for (let i = 0; i < 120; i++) {
    const [action] = await c.listActions(run.id);
    if (action) return action;
    await sleep(30);
  }
  assert.fail("Missing human action: " + JSON.stringify(await c.getRun(run.id)));
}
async function result(c, run) {
  const done = await wait(c, run);
  assert.equal(done.state, "succeeded", done.error);
  return JSON.parse(done.output);
}
test("native MCP is opt-in, authenticated, bounded to the current session and rechecked on disable", async t => {
  const { dir, start } = await harnessHost(t);
  await installMcp(dir);
  const { client: c } = await start("*");
  for (const harnessId of ["codex", "claude", "pi"]) {
    const bot = await c.createBot("Tools", "", { harnessId, enabledTools: [] });
    const conversation = await c.createConversation(bot.id);
    const ask = async (...calls) => result(c, await c.sendMessage(conversation.id, JSON.stringify(calls), randomUUID()));
    assert.deepEqual((await ask()).names, []);
    for (const name of ["computer_use", "sandbox_bash", "local_bash", "get_utc_time", "generate_pptx", "save_text_artifact", "web_search", "fetch_webpage", "unknown"])
      await assert.rejects(c.setBotTool(bot.id, name, true), { code: "tool_not_found" });
    await c.setBotTool(bot.id, "ask_user", true);
    const first = await ask(["ask_user", { bad: 1 }], ["save_text_artifact"], ["computer_use"], ["get_utc_time"]);
    assert.deepEqual(first.names, ["ask_user"]);
    assert.deepEqual(first.results.map(r => r.isError), [true, true, true, true]);
    const next = await ask();
    assert.equal(next.pid, first.pid);
    const group = await c.createGroup("Room");
    await c.addGroupMember(group.id, "bot", bot.id);
    const dispatch = await c.postGroupMessage(group.id, { input: "[]", mentionedBotIds: [bot.id] }, randomUUID());
    assert.notEqual((await result(c, dispatch.runs[0])).pid, first.pid);
    await c.setBotTool(bot.id, "ask_user", false);
    const after = await ask();
    assert.notEqual(after.pid, next.pid);
    assert.deepEqual(after.names, []);
  }
});

test("concurrent questions serialize, answers resume and revocation stops a pending call", async t => {
  const { dir, start } = await harnessHost(t);
  await installMcp(dir);
  const { client: c } = await start();
  const bot = await c.createBot("Tools", "", { harnessId: "claude", enabledTools: ["ask_user"] });
  const conversation = await c.createConversation(bot.id);
  const send = (...calls) => c.sendMessage(conversation.id, JSON.stringify(calls), randomUUID());
  const question = ["ask_user", { question: "Which?" }];
  const run = await send(question, question);
  for (const text of ["blue", "green"]) {
    const action = await pending(c, run);
    assert.equal(action.toolName, "ask_user");
    const live = await c.runTrajectory(run.id);
    assert.equal(live.activeStep.category, "ask_user");
    assert.equal(live.activeStep.status, "pending");
    assert.equal((await c.listActions(run.id)).length, 1);
    await c.resolveAction(action.id, { decision: "answer", text });
  }
  const { results } = await result(c, run);
  assert.deepEqual(results.map(r => r.content[0].text).sort(), ["blue", "green"]);
  const done = await c.runTrajectory(run.id);
  assert.equal(done.toolCalls, 2);
  assert.equal(done.spans.filter(s => s.kind === "tool").length, 2);
  assert.ok(!done.spans.some(s => s.kind === "harness" && s.category === "tool"));
  assert.equal(done.activeStep, null);
  const cancelled = await send(question);
  const action = await pending(c, cancelled);
  await c.setBotTool(bot.id, "ask_user", false);
  await assert.rejects(c.resolveAction(action.id, { decision: "answer", text: "late" }));
  assert.notEqual((await wait(c, cancelled)).state, "succeeded");
});

test("loopback rejects another session's token, idle access and oversized requests", async t => {
  const { harnessMcp } = await import("../../packages/execution/dist/harness-mcp.js");
  const create = async () => {
    const env = {};
    const server = await harnessMcp("codex", "", [], env);
    t.after(() => server.close());
    const token = env.HYPERBOT_MCP_TOKEN;
    const url = server.config.hyperbot.url;
    const post = (body, key = token) => fetch(url, {
      method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify(body),
    });
    return { server, token, post };
  };
  const a = await create(), b = await create();
  const list = { method: "tools/list", jsonrpc: "2.0", id: 1 };
  assert.equal((await a.post(list)).status, 403);
  const tools = { definitions: [{ name: "test", binding: "private" }], call: () => assert.fail() };
  for (const { server } of [a, b]) server.enter(tools, assert.fail);
  assert.equal((await b.post(list, a.token)).status, 403);
  assert.equal((await a.post(list, b.token)).status, 403);
  assert.deepEqual((await (await a.post(list)).json()).result.tools, [{ name: "test" }]);
  assert.equal((await a.post({ ...list, params: "x".repeat(262144) })).status, 413);
  assert.equal((await (await a.post({ ...list, method: "tools/call", params: { name: "test", arguments: [] } })).json()).error.code, -32602);
  a.server.leave();
  assert.equal((await a.post(list)).status, 403);
});
