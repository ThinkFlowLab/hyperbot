import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { workspaceOffers } from "../../packages/execution/dist/harness-tools.js";
import { invocationDefinition } from "../../packages/execution/dist/tools.js";
import { stop } from "../support/process.mjs";
import { installMcp } from "../support/harness-mcp.mjs";
import { harnessHost } from "../support/local-harness.mjs";
import { modelReply, startFakeModel } from "../support/openai.mjs";

async function setup(t, model, configured = false) {
  const { dir, start } = await harnessHost(t, model);
  await installMcp(dir);
  const { client } = await start("*", {
    PATH: [dir, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    ...(configured && { HYPERBOT_LOCAL_WORKSPACE: dir }),
  });
  return client;
}
const command = text => ["local_bash", { command: text }];
const write = command("python3 -c 'open(\"data.bin\",\"wb\").write(bytes([0,1,255]))'; printf private > note; cat note");
const send = (c, chat, ...calls) => c.sendMessage(chat.id, JSON.stringify(calls), randomUUID());
const wait = (c, run) => c.waitForRun(run.id, undefined, AbortSignal.timeout(20000));
async function result(c, run) {
  const done = await wait(c, run);
  assert.equal(done.state, "succeeded", done.error);
  return JSON.parse(done.output);
}
const receipt = ({ results }, i = 0) => JSON.parse(results[i].content[0].text);
async function pending(c, run) {
  for (let i = 0; i < 250; i++) {
    const action = (await c.listActions(run.id)).find(a => a.status === "pending");
    if (action) return action;
    await sleep(30);
  }
  assert.fail("Missing approval " + JSON.stringify(await c.getRun(run.id)));
}
const mode = async (c, bot) => (await c.listBotTools(bot.id, undefined, { includeWorkspace: true })).filter(t => t.name.startsWith("workspace_") && t.enabled).map(t => t.name);

test("Codex, Pi and Claude default to private, offline scratch with separately approved binary downloads", async t => {
  const c = await setup(t);
  for (const harnessId of ["codex", "pi", "claude"]) {
    const bot = await c.createBot("Coder", "", { harnessId });
    assert.deepEqual(await mode(c, bot), ["workspace_auto"]);
    const chat = await c.createConversation(bot.id);
    const first = await result(c, await send(c, chat, write));
    assert.deepEqual(first.names.sort(), ["export_local_file", "local_apply_patch", "local_bash", "read_tool_result"]);
    const created = receipt(first);
    if (process.platform === "linux" && created.status === "sandbox_unavailable") {
      assert.match(created.stderr, /bubblewrap/);
      assert.equal(created.stdout, "");
      continue;
    }
    assert.equal(created.stdout, "private", JSON.stringify(created));
    const read = command('test ! -r /etc/passwd && test -z "$AWS_SECRET_ACCESS_KEY$HYPERBOT_MCP_TOKEN" && cat note');
    const resumed = receipt(await result(c, await send(c, chat, read)));
    assert.equal(resumed.stdout, "private", JSON.stringify(resumed));
    assert.equal(resumed.workspace, "resumed");
    const fresh = await c.createConversation(bot.id);
    assert.equal(receipt(await result(c, await send(c, fresh, command("test ! -e note")))).exitCode, 0);
    const run = await send(c, chat, ["export_local_file", { path: "data.bin" }]);
    const approval = await pending(c, run);
    assert.equal(approval.parameters.path, "data.bin");
    assert.deepEqual(await c.listArtifacts(run.id), []);
    await c.resolveAction(approval.id, { decision: "approve" });
    assert.match((await result(c, run)).results[0].content[0].text, /Artifact ID/);
    const [file] = await c.listArtifacts(run.id);
    assert.deepEqual([...new Uint8Array(await (await c.downloadArtifact(file.id)).arrayBuffer())], [0, 1, 255]);
    const group = await c.createGroup("Project");
    await c.addGroupMember(group.id, "bot", bot.id);
    const groupCall = async () => {
      const { runs } = await c.postGroupMessage(group.id, {
        input: JSON.stringify([command("test ! -e note && touch note")]), mentionedBotIds: [bot.id],
      }, randomUUID());
      return result(c, runs[0]);
    };
    for (let i = 0; i < 2; i++) {
      const answer = await groupCall();
      assert.ok(!answer.names.includes("local_apply_patch"));
      assert.equal(receipt(answer).exitCode, 0);
    }
    await c.setBotTool(bot.id, "workspace_chat", true);
    await c.setBotTool(bot.id, "workspace_auto", true);
    assert.equal(receipt(await result(c, await send(c, chat, command("test ! -e note")))).exitCode, 0);
  }
});

test("ask each time serializes requests, supports refusal, and revokes pending approvals atomically", async t => {
  const c = await setup(t);
  const bot = await c.createBot("Coder", "", { harnessId: "codex", enabledTools: ["workspace_ask"] });
  const chat = await c.createConversation(bot.id);
  const patch = ["local_apply_patch", { patch: "*** Begin Patch\n*** Add File: hello\n+world\n*** End Patch", verify: "cat hello" }];
  const run = await send(c, chat, patch, command("cat hello"));
  const first = await pending(c, run);
  assert.deepEqual(first.parameters, patch[1]);
  await c.resolveAction(first.id, { decision: "approve" });
  const second = await pending(c, run);
  assert.equal(second.parameters.command, "cat hello");
  await c.resolveAction(second.id, { decision: "deny" });
  const answer = await result(c, run);
  const applied = receipt(answer);
  if (applied.status !== "sandbox_unavailable") assert.equal(applied.stdout.trim(), "world", JSON.stringify(applied));
  assert.equal(answer.results[1].isError, true);
  const blocked = await send(c, chat, write);
  const late = await pending(c, blocked);
  await c.setBotTool(bot.id, "workspace_chat", true);
  assert.deepEqual(await mode(c, bot), ["workspace_chat"]);
  await assert.rejects(c.resolveAction(late.id, { decision: "approve" }));
  assert.equal((await wait(c, blocked)).error, "execution_authorization_revoked");
  assert.deepEqual((await result(c, await send(c, chat, write))).names, []);
});

test("configured host paths never reach local harnesses, unsupported or conflicting modes fail closed", async t => {
  const c = await setup(t, undefined, true);
  const bot = await c.createBot("Coder", "", { harnessId: "codex" });
  assert.deepEqual(await mode(c, bot), []);
  await assert.rejects(c.setBotTool(bot.id, "workspace_auto", true), { code: "tool_not_found" });
  await assert.rejects(c.createBot("Invalid", "", { enabledTools: ["workspace_chat", "workspace_auto"] }), { code: "invalid_bot_tools" });
  await assert.rejects(c.createBot("Invalid", "", { harnessId: "pi", enabledTools: ["workspace_auto"] }), { code: "invalid_bot_harness" });
  assert.deepEqual((await result(c, await send(c, await c.createConversation(bot.id), write))).names, []);
});

test("built-in Bot uses the same workspace policy across native worker turns", async t => {
  let offered;
  const model = await startFakeModel(t, (body, response) => {
    offered = body.tools.map(t => t.function.name);
    const call = body.messages.at(-1).role === "user" && offered.includes("local_bash");
    modelReply(response, body, call ? { role: "assistant", content: null, tool_calls: [{
      id: randomUUID(), type: "function", function: { name: "local_bash", arguments: JSON.stringify({ command: "echo test" }) },
    }] } : { role: "assistant", content: "Done" }, { id: randomUUID(), model: "workspace" });
  });
  const c = await setup(t, { url: model.url, name: "workspace" });
  const bot = await c.createBot("Built-in");
  assert.deepEqual(await mode(c, bot), ["workspace_auto"]);
  const chat = await c.createConversation(bot.id);
  for (const setting of ["workspace_auto", "workspace_chat", "workspace_ask"]) {
    await c.setBotTool(bot.id, setting, true);
    assert.deepEqual(await mode(c, bot), [setting]);
    const run = await c.sendMessage(chat.id, setting, randomUUID());
    if (setting === "workspace_ask") {
      const action = await pending(c, run);
      assert.equal(action.parameters.command, "echo test");
      await c.resolveAction(action.id, { decision: "deny" });
    }
    const done = await wait(c, run);
    assert.equal(done.output, "Done", done.error);
    for (const name of ["local_bash", "local_apply_patch", "export_local_file"])
      assert.equal(offered.includes(name), setting !== "workspace_chat", setting + " " + name);
    assert.equal((await c.runTrajectory(run.id)).toolCalls, setting === "workspace_chat" ? 0 : 1);
  }
});

test("a host upgrade keeps old grants on replay and persists a deliberate change across restarts", async t => {
  const { dir, start } = await harnessHost(t);
  const old = await start("codex", { HYPERBOT_LOCAL_WORKSPACE: dir });
  const options = { harnessId: "codex", idempotencyKey: randomUUID() };
  const bot = await old.client.createBot("Original", "", options);
  await stop(old.child);
  const current = await start("codex");
  const replay = await current.client.createBot("Original", "", options);
  assert.equal(replay.id, bot.id);
  assert.deepEqual(await mode(current.client, bot), ["workspace_chat"]);
  await current.client.setBotTool(bot.id, "workspace_ask", true);
  await stop(current.child);
  const { client } = await start("codex");
  assert.deepEqual(await mode(client, bot), ["workspace_ask"]);
  assert.deepEqual((await client.listBotTools(bot.id)).map(t => t.name), ["harness_connectors", "ask_user"]);
});

test("built-in workspace controls cover Docker tools and intermediate file calls without granting shared folders", () => {
  const provider = { producesIntermediate: () => true };
  const offers = ["sandbox_python", "sandbox_bash", "sandbox_python_file", "local_bash", "ask_user"].map(name => ({
    kind: "local", provider, definition: { name, effect: name === "sandbox_python_file" ? "write" : "read" },
  }));
  const names = items => items.map(o => o.definition.name);
  const forMode = setting => workspaceOffers(offers, new Set([setting]), false);
  assert.deepEqual(names(forMode("workspace_chat")), ["ask_user"]);
  const ask = forMode("workspace_ask");
  assert.deepEqual(names(ask), ["sandbox_python", "sandbox_bash", "sandbox_python_file", "ask_user"]);
  for (const offer of ask.slice(0, 3)) assert.equal(invocationDefinition(offer, {}, "run").effect, "write");
  assert.equal(invocationDefinition(forMode("workspace_auto")[2], {}, "run").effect, "read");
});
