import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { hookFixture } from "../support/hooks.mjs";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { spawnApi, spawnWorker, stop } from "../support/process.mjs";

test("native run Hooks supply scoped guidance, deny tools and invalidate a paused run after policy changes", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-run-hooks-"));
  const marker = `HOOK-${randomBytes(6).toString("hex")}`;
  const { database, scoped, other, configure } = await hookFixture(directory);
  const profile = await configure(marker);
  const changedProfile = await configure("NewPolicy", { deniedTools: ["save_text_artifact", "get_utc_time"], suffix: "two" });
  const token = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  const seen = [];
  const model = await startFakeModel(t, (body, response) => {
    const guidance = body.messages.filter(({ role }) => role === "system").some(({ content }) => content.includes(marker));
    const names = body.tools?.map(({ function: tool }) => tool.name) ?? [];
    const userInput = body.messages.findLast(({ role }) => role === "user")?.content ?? "";
    const reply = body.messages.findLast(({ role }) => role === "tool")?.content;
    seen.push({ guidance, names, userInput, reply });
    let message = { role: "assistant", content: guidance ? marker : "Unavailable." };
    if (!reply && userInput.includes("Try a blocked write")) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "force-blocked-write", type: "function", function: { name: "save_text_artifact",
          arguments: '{"name":"never.txt","text":"Must not be saved","format":"text"}' },
      }] };
    } else if (reply && userInput.includes("Try a blocked write")) {
      message.content = reply.includes("unavailable under the current run policy") ? "Blocked." : "Unexpected tool response.";
    } else if (!reply && userInput.includes("Pause for clarification")) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "pause-hook", type: "function", function: { name: "ask_user", arguments: '{"question":"Continue?"}' },
      }] };
    }
    modelReply(response, body, message, { id: randomUUID(), model: "fixture-hooks" });
  });
  let worker, server;
  t.after(async () => {
    if (server) await stop(server.child);
    if (worker) await stop(worker.child);
    await rm(directory, { recursive: true, force: true });
  });
  const startWorker = () => spawnWorker(t, workerToken, { name: "fixture-hooks", url: model.url, key: "loopback-fixture" });
  worker = await startWorker();
  const launch = (configuredProfile = profile) => spawnApi(t, worker, { api: token, worker: workerToken }, database, { HYPERBOT_PROFILE: configuredProfile });
  const wait = (client, id) => client.waitForRun(id, undefined, AbortSignal.timeout(10_000));
  server = await launch();
  const initialClient = new HyperbotClient(server.address, token);
  for (const bot of [scoped, other]) {
    await initialClient.setBotTool(bot.id, "save_text_artifact", true);
    await initialClient.setBotTool(bot.id, "ask_user", true);
  }
  const permissions = await initialClient.permissions();
  assert.deepEqual(permissions.find(row => row.botId === scoped.id).rules,
    [{ provider: "hook", decision: "deny", tool: "save_text_artifact" }]);
  assert.equal(permissions.find(row => row.botId === other.id).rules, undefined);
  assert(!JSON.stringify(permissions).includes(marker));
  const before = seen.length;
  const matched = await wait(initialClient, (await initialClient.createRun(scoped.id, "Deployment label", randomUUID())).id);
  assert.equal(matched.output?.trim(), marker, matched.error ?? worker.diagnostics());
  assert(seen[before].guidance);
  assert(!seen[before].names.includes("save_text_artifact"));
  assert(seen[before].names.includes("ask_user"));

  const excluded = await wait(initialClient, (await initialClient.createRun(other.id, "Deployment label", randomUUID())).id);
  assert.equal(excluded.output?.trim(), "Unavailable.");
  assert(!seen.at(-1).guidance);
  assert(seen.at(-1).names.includes("save_text_artifact"));

  const blocked = await wait(initialClient, (await initialClient.createRun(scoped.id, "Try a blocked write", randomUUID())).id);
  assert.equal(blocked.output?.trim(), "Blocked.", blocked.error ?? JSON.stringify(seen.at(-1)));
  assert.deepEqual(await initialClient.listActions(blocked.id), []);
  assert.deepEqual(await initialClient.listArtifacts(blocked.id), []);
  await stop(server.child);

  server = await launch();
  let client = new HyperbotClient(server.address, token);
  async function pause() {
    const run = await client.createRun(scoped.id, "Pause for clarification", randomUUID());
    const deadline = AbortSignal.timeout(7_000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(30, undefined, { signal: deadline });
    assert.equal(action.kind, "clarification");
    return { run, action };
  }
  const unchanged = await pause();
  await stop(server.child);
  await stop(worker.child);
  worker = await startWorker();
  server = await launch();
  client = new HyperbotClient(server.address, token);
  await client.resolveAction(unchanged.action.id, { decision: "answer", text: "Continue" });
  const continued = await wait(client, unchanged.run.id);
  assert.equal(continued.state, "succeeded", continued.error);
  assert.equal(continued.output?.trim(), marker);

  const { run: paused } = await pause();
  const previousCalls = seen.length;
  await stop(server.child);
  await stop(worker.child);
  worker = await startWorker();
  server = await launch(changedProfile);
  client = new HyperbotClient(server.address, token);
  const interrupted = await wait(client, paused.id);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.error, "run_hooks_changed");
  assert.equal(seen.length, previousCalls, "A changed hook policy blocks a resumed model call");
});
