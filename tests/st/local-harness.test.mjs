import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { harnessHost, installClis } from "../support/local-harness.mjs";
import { stop } from "../support/process.mjs";

const wait = (client, run, events) => client.waitForRun(run.id, e => events?.push(e.id), AbortSignal.timeout(20000));

test("native execution routes each Bot and restores scoped history with the native Worker offline", async t => {
  const { dir, start } = await harnessHost(t);
  const first = await start();
  const client = first.client;
  const listings = (await client.capabilities()).localHarnesses;
  assert.ok(listings.every(h => h.tools.includes("harness_connectors") && !h.tools.includes("computer_use")));
  assert.deepEqual(listings.map(({ tools, ...cli }) => cli), [
    { id: "codex", name: "Codex", available: true }, { id: "claude", name: "Claude Code", available: true },
  ]);
  const options = { harnessId: "codex", idempotencyKey: randomUUID() };
  const a = await client.createBot("A", "Brief", options);
  const b = await client.createBot("B", "Precise", { harnessId: "claude" });
  assert.equal((await client.createBot("A", "Brief", options)).id, a.id);
  await assert.rejects(client.createBot("A", "Brief", { ...options, harnessId: "claude" }), { code: "idempotency_conflict" });
  await client.updateOwnerMemory({ capture: true, preference: "Private preference" });
  assert.deepEqual(await client.memoryUse(a.id), { enabled: true });
  assert.deepEqual(await client.memoryCapture(a.id), { enabled: false });
  const conversation = await client.createConversation(a.id);
  const events = [];
  const key = randomUUID();
  const initial = await client.sendMessage(conversation.id, "private α", key);
  const reply = await wait(client, initial, events);
  assert.equal(reply.output, "codex|A|Brief|private α||", reply.error);
  assert.ok(events.length && events.every((id, i) => !i || id > events[i-1]));
  const execution = await Array.fromAsync(client.executionEvents(initial.id));
  const trace = await client.runTrajectory(initial.id);
  assert.ok(trace.spans.some(span => span.kind === "harness"));
  assert.equal(trace.activeStep, null);
  await stop(first.child);
  const next = await start();
  const api = next.client;
  assert.deepEqual((await api.runTrajectory(initial.id)).spans, trace.spans);
  assert.deepEqual(await Array.fromAsync(api.executionEvents(initial.id, execution[0].id)), execution.slice(1));
  assert.equal((await api.sendMessage(conversation.id, "private α", key)).id, initial.id);
  assert.equal((await api.conversationRunSnapshot(conversation.id)).eventCursor >= events.at(-1), true);
  assert.deepEqual((await api.listBots()).map(bot => bot.harnessId), ["codex", "claude"]);
  const again = await wait(api, await api.sendMessage(conversation.id, "next", randomUUID()));
  assert.equal(again.output, "codex|A|Brief|next|private α|");
  const other = await api.createConversation(a.id);
  assert.equal((await wait(api, await api.sendMessage(other.id, "fresh", randomUUID()))).output, "codex|A|Brief|fresh||");
  const group = await api.createGroup("Room");
  for (const bot of [a, b]) await api.addGroupMember(group.id, "bot", bot.id);
  const dispatch = await api.postGroupMessage(group.id, { input: "room", mentionedBotIds: [a.id, b.id] }, randomUUID());
  assert.equal(dispatch.runs.length, 2);
  const results = await Promise.all(dispatch.runs.map(run => wait(api, run)));
  assert.deepEqual(results.map(r => r.output).sort(), ["claude|B|Precise|room||", "codex|A|Brief|room||"]);
  const messages = await api.listGroupMessages(group.id);
  assert.deepEqual(messages.filter(m => m.authorKind === "bot").map(m => m.authorId).sort(), [a.id, b.id].sort());
  const followup = await api.postGroupMessage(group.id, { input: "more", mentionedBotIds: [b.id] }, randomUUID());
  assert.match((await wait(api, followup.runs[0])).output, /^claude\|B\|Precise\|more\|\|room/);
  await unlink(join(dir, "codex"));
  assert.equal((await api.createBot("A", "Brief", options)).id, a.id);
  await assert.rejects(api.createBot("Missing", "", { harnessId: "codex" }), { code: "local_harness_unavailable" });
  assert.equal((await wait(api, await api.sendMessage(other.id, "missing", randomUUID()))).error, "local_harness_unavailable");
  await stop(next.child);
  const off = (await start("")).client;
  assert.equal((await off.capabilities()).localHarnesses, undefined);
  assert.equal((await wait(off, await off.createRun(b.id, "disabled", randomUUID()))).error, "local_harness_unavailable");
  assert.equal((await off.createBot("Default")).harnessId, undefined);
});

test("native execution validates the caller and selection, redacts failures and stops the CLI on cancellation", async t => {
  const { dir, start } = await harnessHost(t);
  const { address, client, diagnostics } = await start("codex");
  const user = await client.createUser("Other");
  const app = await client.createApplication("Other", ["bots"]);
  const other = new HyperbotClient(address, await client.issueAppCredential(app.id, user.id));
  assert.equal((await other.capabilities()).localHarnesses, undefined);
  await assert.rejects(other.createBot("No", "", { harnessId: "codex" }), { code: "local_harness_unavailable" });
  for (const harnessId of ["", null, [], "codex --approve-all", "../cmd", "a\nb"]) {
    await assert.rejects(client.createBot("Invalid", "", { harnessId }), { code: "invalid_bot_harness" });
  }
  await assert.rejects(client.createBot("Denied", "", { harnessId: "claude" }), { code: "local_harness_unavailable" });
  const bot = await client.createBot("Local", "Go", { harnessId: "codex" });
  const sameOwner = new HyperbotClient(address, await client.issueAppCredential(app.id, "local-owner"));
  assert.deepEqual(await sameOwner.listBotTools(bot.id), []);
  await assert.rejects(sameOwner.setBotTool(bot.id, "harness_connectors", true), { code: "tool_not_found" });
  const failed = await wait(client, await client.createRun(bot.id, "fail", randomUUID()));
  assert.equal(failed.error, "local_harness_failed");
  const trace = await client.runTrajectory(failed.id);
  assert.equal(trace.activeStep, null);
  assert.ok(trace.spans.some(step => step.status === "failed"));
  for (const peer of [sameOwner, other]) {
    await assert.rejects(peer.runTrajectory(failed.id), { status: 404 });
    await assert.rejects(peer.executionEvents(failed.id).next(), { status: 404 });
  }
  assert.doesNotMatch(JSON.stringify(failed) + diagnostics(), /PRIVATE-DIAGNOSTIC/);
  await assert.rejects(client.createBot("Tools", "", { harnessId: "codex", enabledTools: ["computer_use"] }), { code: "invalid_bot_harness" });
  await assert.rejects(client.updateBot(bot.id, { modelId: "other" }), { code: "invalid_bot_model" });
  const large = await wait(client, await client.createRun(bot.id, "large", randomUUID()));
  assert.equal(large.error, "local_harness_failed");
  assert.equal(large.output, null);
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "wait", randomUUID());
  let pid;
  for (let i = 0; !pid && i < 150; i++) {
    await sleep(100);
    pid = await readFile(join(dir, "started"), "utf8").catch(() => undefined);
  }
  assert.ok(pid);
  const followup = await client.postMessage(chat.id, { input: "followup", steerIfActive: true }, randomUUID());
  assert.equal(followup.steering, undefined);
  assert.equal(followup.runs.length, 1);
  await client.cancelRun(run.id);
  assert.equal((await wait(client, run)).state, "cancelled");
  assert.equal((await wait(client, followup.runs[0])).state, "succeeded");
  assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
});

test("installing the native runner does not pull in ACP bridges", async () => {
  const lock = await readFile(new URL("../../pnpm-lock.yaml", import.meta.url), "utf8");
  assert.doesNotMatch(lock, /^  ['"]?(?:acpx@|@agentclientprotocol\/|codex-acp@|claude-agent-acp@)/m);
});

test("native discovery ignores bridges, non-executables and unknown commands and refreshes without restart", async t => {
  const { dir, start } = await harnessHost(t);
  await unlink(join(dir, "codex"));
  await installClis(dir, ["codex-acp", "acpx", "unknown"]);
  await writeFile(join(dir, "gemini"), "not executable");
  const { client } = await start("*");
  const ids = async () => (await client.capabilities()).localHarnesses.map(entry => entry.id);
  assert.deepEqual(await ids(), ["claude"]);
  const bin = join(dir, ".local", "bin");
  await mkdir(bin, { recursive: true });
  await installClis(bin, ["cursor-agent", "gemini", "opencode", "pi", "copilot"]);
  assert.deepEqual(await ids(), ["claude", "cursor", "opencode", "gemini", "pi", "copilot"]);
  for (const harnessId of ["cursor", "gemini", "opencode", "pi", "copilot"]) {
    const bot = await client.createBot("Test", "Brief", { harnessId, enabledTools: [] });
    const run = text => client.createRun(bot.id, text, randomUUID()).then(created => wait(client, created));
    const input = '--help; $(echo ignored) "quote" 中文';
    assert.equal((await run(input)).output, [harnessId === "cursor" ? "cursor-agent" : harnessId, "Test", "Brief", input, "", ""].join("|"));
    if (harnessId !== "copilot") assert.equal((await run("malformed")).error, "local_harness_failed");
    if (harnessId !== "copilot") assert.equal((await run("broken")).error, "local_harness_failed");
  }
});
