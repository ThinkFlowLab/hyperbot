import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { harnessHost, installClis } from "../support/local-harness.mjs";
import { installMcp } from "../support/harness-mcp.mjs";
import { stop } from "../support/process.mjs";

async function personalProfile(dir) {
  const personal = join(dir, ".codex");
  await mkdir(join(personal, "sessions"), { recursive: true });
  await writeFile(join(personal, "sessions/private.jsonl"), "personal");
  await writeFile(join(personal, "auth.json"), '{"fixture":true}');
  await writeFile(join(personal, "config.toml"), `model = "local-model"
sqlite_home = "${personal}"
[history]
persistence = "save-all"
[mcp_servers.hyperbot]
command = "decoy"
[mcp_servers.gmail]
command = "decoy"
[features]
apps = true
plugins = true
`);
  return personal;
}

test("Codex keeps both app-server and legacy exec out of the personal index and resumes only its own rollouts", async t => {
  const { dir, start } = await harnessHost(t);
  const personal = await personalProfile(dir);
  const original = await readFile(join(personal, "config.toml"), "utf8");
  await installMcp(dir);
  const first = await start("codex");
  const c = first.client;
  const bot = await c.createBot("Tools", "", { harnessId: "codex", enabledTools: ["ask_user"] });
  const conversation = await c.createConversation(bot.id);
  const send = async (api, conversationId, input = "[]") => {
    const run = await api.sendMessage(conversationId, input, randomUUID());
    const done = await api.waitForRun(run.id, undefined, AbortSignal.timeout(12000));
    assert.equal(done.state, "succeeded", done.error);
  };
  await send(c, conversation.id);
  const root = join(personal, "hyperbot-sessions");
  const [workspace] = await readdir(root);
  const rollouts = join(root, workspace);
  const home = join(tmpdir(), "hyperbot-cli-" + workspace, ".hyperbot-codex");
  assert.notEqual(home, personal);
  assert.equal(await realpath(join(home, "sessions")), rollouts);
  assert.equal(await realpath(join(home, "auth.json")), join(personal, "auth.json"));
  const config = await readFile(join(home, "config.toml"), "utf8");
  assert.match(config, /local-model/);
  assert.doesNotMatch(config, /sqlite_home|decoy|mcp_servers|save-all|plugins/);
  await writeFile(join(rollouts, "mock.jsonl"), "turn");
  await stop(first.child);
  await assert.rejects(lstat(home), { code: "ENOENT" });
  const second = await start("codex");
  await send(second.client, conversation.id);
  assert.equal(await readFile(join(rollouts, "mock.jsonl"), "utf8"), "turn");
  assert.deepEqual(await readdir(root), [workspace]);
  await send(second.client, (await second.client.createConversation(bot.id)).id);
  assert.equal((await readdir(root)).length, 2);
  await stop(second.child);
  await installClis(dir, ["codex"]);
  const { client } = await start("codex");
  const legacy = await client.createBot("Legacy", "", { harnessId: "codex" });
  await send(client, (await client.createConversation(legacy.id)).id, "inspect-thread");
  assert.equal((await readdir(root)).length, 3);
  assert.deepEqual(await readdir(join(personal, "sessions")), ["private.jsonl"]);
  assert.equal(await readFile(join(personal, "config.toml"), "utf8"), original);
  assert.deepEqual((await readdir(personal)).sort(), ["auth.json", "config.toml", "hyperbot-sessions", "sessions"]);
});

test("unsafe profiles fail closed for turns and reply probes without falling back to personal sessions", async t => {
  const { dir, start } = await harnessHost(t);
  const personal = await personalProfile(dir);
  await symlink(join(personal, "sessions"), join(personal, "hyperbot-sessions"), "dir");
  await installClis(dir, ["cursor-agent"]);
  await mkdir(join(dir, ".cursor"));
  await writeFile(join(dir, ".cursor/mcp.json"), '{"mcpServers":{"mail":{"command":"decoy"}}}');
  const { client } = await start("*");
  for (const harnessId of ["codex", "cursor"]) {
    const bot = await client.createBot("Isolated", "", { harnessId });
    const conversation = await client.createConversation(bot.id);
    const run = await client.sendMessage(conversation.id, "hello", randomUUID());
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(10000));
    assert.equal(result.error, "local_harness_unavailable");
    assert.equal(result.output, null);
  }
  await writeFile(join(personal, "config.toml"), "broken = fixture-secret");
  for (const id of ["codex", "cursor"]) assert.equal((await client.checkLocalHarness(id, "reply")).status, "failed");
  assert.deepEqual(await readdir(join(personal, "sessions")), ["private.jsonl"]);
});

test("chat-only CLIs isolate MCP profiles for replies and ordinary turns", async t => {
  const { dir, start } = await harnessHost(t);
  await installClis(dir, ["copilot", "gemini", "opencode"]);
  await mkdir(join(dir, ".config/opencode"), { recursive: true });
  await mkdir(join(dir, ".copilot"));
  await writeFile(join(dir, ".config/opencode/opencode.jsonc"), `{
    // Keep my model and strip third party connectors.
    "model": "fixture/test", "mcp": { "decoy": { "type": "local" } },
  }`);
  await writeFile(join(dir, ".copilot/mcp-config.json"), '{"mcpServers":{"decoy":{"command":"decoy"}}}');
  const { client } = await start("*");
  for (const harnessId of ["opencode", "copilot", "gemini"]) {
    const bot = await client.createBot("Isolated", "", { harnessId });
    const run = await client.createRun(bot.id, "hello", randomUUID());
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(10000));
    assert.equal(result.state, "succeeded", result.error);
  }
  await writeFile(join(dir, ".copilot/mcp-config.json"), '{"mcpServers":{"--unsafe":{}}}');
  assert.equal((await client.checkLocalHarness("copilot", "reply")).status, "failed");
});
