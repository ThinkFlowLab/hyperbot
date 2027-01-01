import { decisionArchive, filler } from "../../../tests/support/rolling-archive.mjs";
import { inspect, submittedExecution, summaryRoute, releaseLabelRequest, rebuildEvidence } from "../../../tests/support/bot-call.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { chromium } from "playwright";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { localAdmin } from "../../../packages/persistence/dist/access.js";
import { archiveNotes, signatureRequest } from "../../../tests/support/buried-preference.mjs";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { start, stop } from "../../../tests/support/process.mjs";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { createChatApp } from "../dist/server.js";
import { oneCallReleaseTask } from "../../../tests/support/usage.mjs";
import { acceptanceModel } from "./gaia-100-fixture.mjs";

const root = resolve(process.env.HYPERBOT_BROWSER_RECORDINGS || "test-results/bot-basics-live");
process.env.HYPERBOT_BROWSER_RECORDINGS = root;

async function eventually(check, timeout = 40_000) {
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    signal.throwIfAborted();
    const result = await check();
    if (result) return result;
    await sleep(120, undefined, { signal });
  }
}

async function setup(t, id, { browser = false, windowTokens, registers = false, cap, capPeriod = "attempt", instructions } = {}) {
  const model = acceptanceModel();
  assert.equal(model.mode, "live", "Set HYPERBOT_GAIA_MODEL_MODE=live for these acceptance cases");
  const temporary = await mkdtemp(join(tmpdir(), "hyperbot-basics-"));
  const directory = join(root, id);
  const dbPath = join(temporary, "state.sqlite");
  await mkdir(directory, { recursive: true });
  const calls = [];
  const sdk = [];
  let worker, host, chat, runner, recording, page, chatUrl;
  const control = { fault: undefined, beforePipe: undefined };
  const proxy = createServer(async (req, res) => {
    try {
      const base = model.url.pathname.replace(/\/$/, "");
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      const endpoint = new URL((base || "/v1") + path.replace(/^\/v1(?=\/)/, ""), model.url.origin);
      if (req.method === "GET" && path.endsWith("/models")) {
        const upstream = await fetch(endpoint, { headers: { authorization: `Bearer ${model.key}` },
          signal: AbortSignal.timeout(3_000) });
        res.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
        return;
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      const entry = { ...inspect(body), at: Date.now(), model: body.model, offered: body.tools?.map(tool => tool.function?.name) };
      calls.push(entry);
      if (await control.fault?.(entry, req, res)) return;
      if (res.destroyed) return;
      const upstream = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${model.key}` },
        body: JSON.stringify(body), signal: AbortSignal.timeout(70_000),
      });
      entry.status = upstream.status;
      const stream = upstream.body && Readable.fromWeb(upstream.body);
      await control.beforePipe?.(entry, stream);
      if (!res.destroyed) {
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        if (stream) {
          if (upstream.headers.get("content-type")?.includes("text/event-stream")) {
            let buffer = "";
            const decoder = new TextDecoder();
            stream.on("data", chunk => {
              buffer += decoder.decode(chunk, { stream: true });
              let end;
              while ((end = buffer.indexOf("\n")) !== -1) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                if (!line.startsWith("data: ") || line.startsWith("data: [DONE]")) continue;
                try {
                  const parsed = JSON.parse(line.slice(6));
                  for (const call of parsed.choices?.[0]?.delta?.tool_calls ?? []) {
                    if (call.function?.name) (entry.requested ??= []).push(call.function.name);
                  }
                } catch { /* Provider framing errors remain visible to the worker. */ }
              }
            });
          }
          stream.on("error", () => res.destroy());
          res.once("close", () => stream.destroy());
          stream.pipe(res);
        } else res.end();
      } else stream?.destroy();
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
      t.diagnostic("Provider proxy: " + error.name);
    }
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    const database = new DatabaseSync(dbPath, { readOnly: true });
    const runs = database.prepare("SELECT id, state, error FROM runs ORDER BY rowid").all();
    const tools = database.prepare("SELECT run_id AS runId, name, status FROM tool_calls ORDER BY rowid").all();
    const windows = database.prepare("SELECT run_id AS runId, type FROM agent_events WHERE type = 'window.switched' ORDER BY rowid").all();
    database.close();
    await recording?.close();
    await runner?.close();
    await chat?.close();
    if (host) await stop(host.child);
    if (worker) await stop(worker.child);
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await writeFile(join(directory, "trace.json"), JSON.stringify({
      model: model.name, endpoint: model.url.origin, sdk, runs, tools, windows, modelCalls: calls.map(({ messages, context, ...entry }) => ({
        ...entry, input: undefined,
        historyTurns: context?.prior_turns?.length, summaries: context?.history_summaries?.length,
      })),
    }, null, 2));
    await rm(temporary, { recursive: true, force: true });
  });

  const workerToken = randomUUID();
  const apiToken = randomUUID();
  const extension = join(temporary, "profile.mjs");
  const components = [];
  if (windowTokens) components.push(`nativeWindowPlugin(${windowTokens})`);
  if (cap) components.push(`modelCapsPlugin({ server: [{ period: ${JSON.stringify(capPeriod)}, calls: ${cap} }] })`);
  const nativeWindow = new URL("../../../packages/agent-core/dist/index.js", import.meta.url).href;
  const usage = new URL("../../../packages/usage/dist/index.js", import.meta.url).href;
  const core = new URL("../../../packages/core/dist/index.js", import.meta.url).href;
  async function setContextPolicy(version, foreignSourceId) {
    const plugins = [...components];
    if (version) plugins.push(`{ id: "agent-context", version: ${JSON.stringify(version)},
      requires: [agentServices.nativeContext], provides: [agentServices.context], activate(host) {
        const native = host.require(agentServices.nativeContext);
        host.provide(agentServices.context, versionedContext(native, ${JSON.stringify(version)}, ${JSON.stringify(foreignSourceId)}));
      } }`);
    await writeFile(extension, `import { agentServices } from ${JSON.stringify(core)};
import { versionedContext } from ${JSON.stringify(new URL("../../../tests/support/bot-call.mjs", import.meta.url).href)};
import { nativeWindowPlugin } from ${JSON.stringify(nativeWindow)};
import { modelCapsPlugin } from ${JSON.stringify(usage)};
export default { apiVersion: 1, id: "bot-basics-live", version: "1", plugins: [${plugins}] };`);
  }
  await setContextPolicy();
  const profile = registers ? await writeProfile(temporary,
    [fileURLToPath(new URL("../../../tests/support/rollover-registers.mjs", import.meta.url))], [], "minimal")
    : await writeProfile(temporary, [extension], ["desktop-cua"]);
  async function bootWorker() {
    worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: model.name,
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${proxy.address().port}/v1`, HYPERBOT_MODEL_KEY: "local-forwarding-proxy",
    }, "Hyperbot worker listening at ", { includeDiagnostics: false });
  }
  async function bootHost() {
    host = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_URL: worker.address,
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_PROFILE: profile, HYPERBOT_DB: dbPath,
      HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_COMPOSIO_API_KEY: "",
    }, "Hyperbot API listening at ", { includeDiagnostics: false });
  }
  function tracked(client) {
    return new Proxy(client, { get(target, property) {
      const method = target[property];
      if (typeof method !== "function") return method;
      if (["events", "conversationEvents", "groupEvents"].includes(property)) return async function* (...args) {
        const receipt = { method: property, at: Date.now(), id: args[0], events: [] };
        sdk.push(receipt);
        for await (const event of method.apply(target, args)) {
          receipt.events.push({ type: event.type });
          yield event;
        }
      };
      return async (...args) => {
        const receipt = { method: property, at: Date.now() };
        sdk.push(receipt);
        try {
          const value = await method.apply(target, args);
          receipt.id = value?.id ?? value?.runId;
          receipt.state = value?.state ?? value?.status;
          return value;
        } catch (error) {
          receipt.status = error.status;
          receipt.error = error.code ?? error.name;
          throw error;
        }
      };
    } });
  }
  await bootWorker();
  await bootHost();
  let client = tracked(new HyperbotClient(host.address, apiToken));
  const bot = await client.createBot("Acceptance", instructions ?? "Follow the current user request and use only the authorized sources.");
  const conversation = await client.createConversation(bot.id);
  if (browser) {
    const accessKey = `bot-basics-${randomUUID()}`;
    chat = createChatApp({ baseUrl: host.address, credential: apiToken, accessKey });
    const address = await chat.listen({ host: "127.0.0.1", port: 0 });
    runner = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
    recording = await recordedContext(runner, id);
    page = await recording.context.newPage();
    page.setDefaultTimeout(40_000);
    chatUrl = address + `/#bot/${bot.id}/${conversation.id}`;
    await page.goto(chatUrl);
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("textbox", { name: "Message" }).waitFor();
  }
  async function send(input, options = {}) {
    const chatId = options.chatId ?? conversation.id;
    if (options.ui) {
      const receipt = page.waitForResponse(response => response.request().method() === "POST"
        && response.url().endsWith("/dispatch"));
      await page.getByRole("textbox", { name: "Message" }).fill(input);
      await page.getByRole("button", { name: /^Send/ }).click();
      const response = await receipt;
      assert(response.ok());
      return (await response.json()).runs[0];
    }
    const result = await client.postMessage(chatId, { input, artifactIds: options.artifactIds }, randomUUID());
    return result.runs[0];
  }
  async function finish(run, state = "succeeded") {
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(60_000));
    assert.equal(result.state, state, JSON.stringify({ error: result.error, output: result.output }));
    return result;
  }
  function seed(entries) {
    const store = new Store(dbPath);
    try {
      return entries.map(([input, output]) => {
        const { run } = store.enqueue(bot.id, conversation.id, input, randomUUID(), localAdmin);
        const lease = store.claim();
        assert.equal(lease?.id, run.id);
        store.finish(run.id, "succeeded", output, null);
        store.releaseRunLease(lease);
        return run.id;
      });
    } finally { store.close(); }
  }
  async function restart() {
    await stop(host.child);
    await stop(worker.child);
    await bootWorker();
    await bootHost();
    client = tracked(new HyperbotClient(host.address, apiToken));
  }
  const sql = (query, ...values) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare(query).all(...values); } finally { db.close(); }
  };
  return { get client() { return client; }, bot, conversation, calls, control, page, send, finish, seed, restart, sql, tracked,
    setContextPolicy, secondClient: () => tracked(new HyperbotClient(host.address, apiToken)),
    chatUrl,
    clientFor: (token) => tracked(new HyperbotClient(host.address, token)) };
}

function add(id, description, options, execute) {
  if (process.env.HYPERBOT_BASICS_CASE && !new RegExp(process.env.HYPERBOT_BASICS_CASE).test(id)) return;
  test(`${id} ${description}`, { timeout: 240_000 }, async (t) => {
    const env = await setup(t, id, options);
    const caseDirectory = join(root, id);
    try {
      await execute(env, t);
      assert(env.calls.some(call => call.status === 200), "No successful response from the live model");
      if (env.page) await sleep(1_500);
      await writeFile(join(caseDirectory, "result.json"), JSON.stringify({ id, status: "passed" }));
    } catch (error) {
      await env.page?.screenshot({ path: join(caseDirectory, "failure.png") }).catch(() => {});
      await writeFile(join(caseDirectory, "result.json"), JSON.stringify({ id, status: "failed", error: error.message }));
      throw error;
    }
  });
}

const tokenText = "RC-1725";
const greeting = "你好！";

add("HX-61", "durable preference and a one-time exception", {}, async env => {
  const { bot } = env;
  const manual = await env.client.addMemory(bot.id, "Use board template V2.", { pinned: true });
  const old = "I always prefer American spelling for board briefings.";
  const newer = "From now on, I always prefer British spelling for board briefings.";
  await env.client.setMemoryCapture(bot.id, true);
  await env.finish(await env.send(old));
  const captured = await eventually(async () => (await env.client.listMemories(bot.id)).find(entry => entry.text === old));
  await env.finish(await env.send(newer));
  await eventually(async () => (await env.client.listMemories(bot.id)).find(entry => entry.text === newer));
  const exception = await env.client.createConversation(bot.id);
  const local = await env.finish(await env.send("For this board briefing only, use American spelling. Output the spelling of colour as a single word.", { chatId: exception.id }));
  assert.match(local.output.toLowerCase(), /\bcolor\b/);
  await eventually(() => !env.sql("SELECT 1 FROM memory_capture_jobs WHERE run_id = ?", local.id).length);
  assert.equal((await env.client.listMemories(bot.id)).find(entry => entry.id === captured.id)?.text, newer);
  await env.restart();
  const next = await env.client.createConversation(bot.id);
  const start = env.calls.length;
  const prompt = "For my board briefing, apply my saved spelling preference. Output only the word color in the preferred spelling.";
  const report = await env.finish(await env.send(prompt, { chatId: next.id }));
  const notes = submittedExecution(env.calls, start, prompt).context?.bot_notes;
  assert(notes?.includes(newer) && !notes.includes(old), "Restarted Bot must see only the current spelling preference");
  assert.match(report.output.toLowerCase(), /\bcolour\b/);
  const memories = await env.client.listMemories(bot.id);
  assert.deepEqual(memories.map(({ id }) => id).sort(), [manual.id, captured.id].sort());
  assert.equal(memories.find(entry => entry.id === captured.id).version, 2);
});

add("HX-62", "deleted preference survives in-flight extraction and restart", {
  // The pending operation under test is background capture. No human is available to answer a clarification.
  instructions: "Acknowledge preference statements in one short sentence without asking questions or calling tools. "
    + "For questions about saved preferences, answer using only the authorized sources.",
}, async env => {
  const pref = "I always prefer whole numbers for warehouse amounts.";
  await env.client.setMemoryCapture(env.bot.id, true);
  await env.finish(await env.send(pref));
  const saved = await eventually(async () => (await env.client.listMemories(env.bot.id)).find(entry => entry.text === pref));
  const entered = Promise.withResolvers();
  let block = true;
  env.control.fault = async (call, _req, res) => {
    if (!block || call.kind !== "memory-extraction") return false;
    entered.resolve();
    await new Promise(resolve => res.once("close", resolve));
    return true;
  };
  const duplicate = await env.finish(await env.send(pref));
  await Promise.race([entered.promise, sleep(30_000, undefined, { ref: false }).then(() => assert.fail("Capture never reached the proxy"))]);
  await env.client.deleteMemory(env.bot.id, saved.id, saved.version);
  block = false;
  await env.restart();
  await eventually(() => env.sql("SELECT 1 FROM memory_capture_jobs WHERE run_id = ?", duplicate.id).length === 0);
  assert.deepEqual(await env.client.listMemories(env.bot.id), []);
  const fresh = await env.client.createConversation(env.bot.id);
  const freshStart = env.calls.length;
  const noPreference = await env.finish(await env.send("What money-format preference is saved? If none, reply NONE.", { chatId: fresh.id }));
  assert.match(noPreference.output, /NONE/i);
  const freshCalls = env.calls.slice(freshStart).filter(call => call.kind === "execution");
  assert(freshCalls.length > 0);
  assert(!freshCalls.some(call => JSON.stringify(call.messages).includes(pref)));
  const updated = "I always prefer exactly two decimal places for warehouse amounts.";
  await env.finish(await env.send(updated, { chatId: fresh.id }));
  await eventually(async () => (await env.client.listMemories(env.bot.id)).find(entry => entry.text === updated));
});

add("HX-63", "memory scope across group, separate Bot and another application", {}, async env => {
  const marker = "PRIVATE-K71";
  const shared = "SHARED-Y92";
  const other = await env.client.createBot(env.bot.name, "Report only the delivery rules available in your Bot notes.");
  await env.client.addMemory(env.bot.id, `For release summary delivery, use ${marker}.`, { pinned: true });
  await env.client.addMemory(env.bot.id, `For release summary delivery, include ${shared}.`, { visibility: "shared", pinned: true });
  await env.client.setMemoryCapture(env.bot.id, true);
  const input = "List my saved release summary delivery rules. Use the exact labels from Bot notes.";
  const privateRun = await env.finish(await env.send(input));
  assert(privateRun.output.includes(marker));
  // Capture is enabled for the owner's private turn. Its asynchronous extraction
  // can start after postGroupMessage returns, so drain it before measuring isolation.
  await eventually(() => !env.sql("SELECT 1 FROM memory_capture_jobs WHERE run_id = ?", privateRun.id).length);
  const publicStart = env.calls.length;
  const group = await env.client.createGroup("Operations");
  await env.client.addGroupMember(group.id, "bot", env.bot.id);
  const result = await env.client.postGroupMessage(group.id, { input, mentionedBotIds: [env.bot.id] }, randomUUID());
  const groupAnswer = await env.finish(result.runs[0]);
  assert(!groupAnswer.output.includes(marker));
  const groupCall = env.calls.findLast(call => call.kind === "execution");
  assert(!JSON.stringify(groupCall.messages).includes(marker));
  assert(JSON.stringify(groupCall.messages).includes(shared));
  const otherAnswer = await env.finish(await env.client.createRun(other.id, input, randomUUID()));
  assert(!otherAnswer.output.includes(marker));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  const app = await env.client.createApplication("Separate workspace app", ["bots"]);
  const user = await env.client.createUser("Independent caller");
  const remote = env.clientFor(await env.client.issueAppCredential(app.id, user.id));
  await assert.rejects(remote.listMemories(env.bot.id), { status: 404 });
  await env.client.shareBot(env.bot.id, app.id, user.id);
  const remoteChat = await remote.createConversation(env.bot.id);
  const remoteRun = await remote.sendMessage(remoteChat.id, input, randomUUID());
  const isolated = await remote.waitForRun(remoteRun.id, undefined, AbortSignal.timeout(45_000));
  assert.equal(isolated.state, "succeeded");
  assert(!isolated.output.includes(marker));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  const schedule = await env.client.createSchedule({
    name: "Synthetic release summary", botId: env.bot.id, groupId: group.id,
    instruction: "Prepare a public release summary. I always prefer SCHED-ONLY formatting.",
    timeZone: "UTC", cadence: "once", startAtLocal: new Date(Date.now() + 86_400_000).toISOString().slice(0, 16),
  });
  const occurrence = await env.client.runScheduleNow(schedule.id, randomUUID());
  const scheduled = await env.finish({ id: occurrence.runId });
  assert(!scheduled.output.includes(marker));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  // A queued job would otherwise escape a check made just after the final reply.
  assert.equal(env.sql("SELECT 1 FROM memory_capture_jobs").length, 0);
  const later = env.calls.slice(publicStart);
  assert.equal(later.filter(entry => entry.kind === "memory-extraction").length, 0);
  assert(!later.some(entry => JSON.stringify(entry.messages).includes(marker)));
  assert(!(await env.client.listMemories(env.bot.id)).some(entry => entry.text.includes("SCHED-ONLY")));
});

add("HX-64", "stale Chat edit cannot overwrite a concurrent SDK edit", { browser: true }, async env => {
  const saved = await env.client.addMemory(env.bot.id, "Weekly report titles use the old template.");
  const text = "Weekly report titles use the actual publication date.";
  const { page } = env;
  async function edit() {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Memory", exact: true }).click();
    await page.locator(`[data-edit-memory="${saved.id}"]`).click();
    await page.getByLabel("Edit memory").fill(text);
  }
  async function save(status) {
    const response = page.waitForResponse(r => r.url().endsWith("/memories/" + saved.id) && r.request().method() === "PATCH");
    await page.locator("#memory-form button[type=submit]").click();
    assert.equal((await response).status(), status);
  }
  await edit();
  const concurrent = await env.client.updateMemory(env.bot.id, saved.id, { text: "Weekly report titles include the week.", expectedVersion: saved.version });
  await save(409);
  assert.equal((await env.client.listMemories(env.bot.id))[0].text, concurrent.text);
  await page.reload();
  await edit();
  await save(200);
  await page.getByText(text, { exact: true }).waitFor();
  assert.deepEqual((await env.client.listMemories(env.bot.id)).map(({ text, version }) => ({ text, version })),
    [{ text, version: concurrent.version + 1 }]);
  assert.equal((await env.client.memoryHistory(env.bot.id, saved.id)).length, 3);
  const fresh = await env.client.createConversation(env.bot.id);
  const recalled = await env.finish(await env.send("What date should I use in weekly report titles according to my Bot notes? Reply in English with only the rule.", { chatId: fresh.id }));
  assert.match(recalled.output.normalize("NFKC"), /publication date|发布日期/i);
  assert(JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(text));
});

// Pin the history pressure independently of the provider's advertised capacity.
// The archive must cross the compaction boundary even on a 1M route.
const pressureWindow = { windowTokens: 16_384 };

add("HX-65", "rolling compaction preserves a superseded decision", pressureWindow, async env => {
  const reference = randomUUID().slice(0, 8);
  const [oldSource] = env.seed(decisionArchive("Decision DEC-12. We will label exports LEGACY.",
    "Recorded DEC-12 as LEGACY. Archive reference " + reference));
  const first = await env.finish(await env.send("Report the active export label and cite its decision ID."));
  assert.match(first.output, /DEC-12|LEGACY/i);
  const compactions = () => env.calls.filter(entry => entry.kind === "compaction" && entry.status === 200).length;
  const firstCount = compactions();
  assert(firstCount > 0, "The original decision must trigger compaction");
  const [newSource] = env.seed(decisionArchive("Decision DEC-29 replaces DEC-12. The active export label is FERN.", "DEC-29 makes FERN current and marks LEGACY superseded."));
  const prompt = "What is the current export label and which decision changed it? Include the previous decision ID if available.";
  const next = await env.finish(await env.send(prompt));
  assert.match(next.output, /FERN/i);
  assert.match(next.output, /DEC-29/i);
  assert(compactions() > firstCount, "The replacement must trigger another compaction");
  await env.restart();
  const after = await env.finish(await env.send(prompt));
  assert.match(after.output, /FERN/i);
  assert.match(after.output, /DEC-29/i);
  const context = await env.client.runContext(after.id);
  assert.equal(context.strategy.id, "agent-core-full-compact");
  assert(context.fragments.some(fragment => fragment.kind === "summary" && fragment.sourceIds.length));
  const selectedIds = context.fragments.flatMap(fragment => fragment.sourceIds ?? [fragment.sourceId]);
  assert(selectedIds.includes(oldSource) && selectedIds.includes(newSource));
  const recovered = await env.finish(await env.send(
    "Use search_sessions for DEC-12 in this conversation and read_session_turn on the earliest matching turn. " +
    "Set scope=current on both. Return only the eight-character archive reference from the original reply."));
  assert.equal(recovered.output.trim(), reference);
  const reads = env.sql("SELECT name, content FROM tool_calls WHERE run_id = ? AND status = 'complete'", recovered.id);
  for (const name of ["search_sessions", "read_session_turn"]) {
    assert(reads.some(row => row.name === name && JSON.parse(row.content).turns?.some(turn => turn.id === oldSource)),
      name + " must retrieve the original decision in this conversation");
  }
});

add("HX-66", "failed compaction falls back to authorized recent source text", pressureWindow, async env => {
  env.seed([...filler(7), ["Latest approved release marker is " + tokenText, "I recorded the latest marker."]]);
  for (const kind of ["unavailable", "invalid", "timeout"]) {
    env.control.fault = async (call, _req, res) => {
      if (call.kind !== "compaction") return false;
      call.fault = kind;
      if (kind === "unavailable") res.writeHead(503).end();
      else if (kind === "invalid") res.writeHead(200, { "content-type": "application/json" }).end("{}");
      else await sleep(27_000, undefined, { ref: false });
      return true;
    };
    const result = await env.finish(await env.send("Give the latest approved release marker from the recent messages. Return only the marker."));
    assert.match(result.output, new RegExp(tokenText));
    const context = await env.client.runContext(result.id);
    assert(!context.fragments.some(fragment => fragment.kind === "summary"));
    assert.equal(context.fallbackFrom?.id, "agent-core-full-compact");
    assert(env.calls.some(call => call.fault === kind));
  }
  env.control.fault = undefined;
  const foreign = await env.client.createConversation(env.bot.id);
  const foreignRun = await env.finish(await env.send("Record that other conversation's marker is OTHER-SCOPE-V544.", { chatId: foreign.id }));
  await env.setContextPolicy("foreign-source-fixture", foreignRun.id);
  await env.restart();
  const result = await env.finish(await env.send("Give the latest approved release marker from the recent messages. Return only the marker."));
  assert.match(result.output, new RegExp(tokenText));
  const recovered = await env.client.runContext(result.id);
  assert.equal(recovered.fallbackFrom?.version, "foreign-source-fixture");
  assert(!JSON.stringify(recovered.fragments).includes(foreignRun.id));
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes("OTHER-SCOPE-V544"));
});

// Keep room for the correction and required handoff in the 40% retention budget.
// Unrelated application tools would crowd out the second switch before approval.
add("HX-67", "native windows, review approval and cold continuation", { registers: true }, async env => {
  for (const name of ["read_file", "list_files", "save_text_artifact"]) await env.client.setBotTool(env.bot.id, name, true);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let steering;
  env.control.fault = async call => {
    if (call.kind === "execution" && call.offered?.includes("read_file")) {
      entered.resolve();
      await release.promise;
    }
    return false;
  };
  const run = await env.send("Audit order A14 using two registers in sequence. Use read_file for the contract and list_files for the signed evidence, using key Q-936. A register may need to be reopened after native rollover. The final audit.md must include the order, signed approval ID and effective amount, incorporating any live correction. Use save_text_artifact with format markdown.");
  try {
    await Promise.race([entered.promise, sleep(25_000, undefined, { ref: false }).then(() => assert.fail("Audit execution did not start"))]);
    steering = await env.client.steerRun(run.id, "Correction V-882: the effective amount for A14 is 975 GBP. Cite V-882 and use 975 GBP as the effective amount in audit.md.", randomUUID(), 0);
  } finally { release.resolve(); }
  const approval = await eventually(async () => {
    const current = await env.client.getRun(run.id);
    assert(!["succeeded", "interrupted", "failed", "cancelled"].includes(current.state),
      JSON.stringify({ state: current.state, error: current.error, output: current.output,
        tools: env.sql("SELECT name, status FROM tool_calls WHERE run_id = ?", run.id),
        model: env.calls.map(call => ({ kind: call.kind, status: call.status })) }));
    return (await env.client.listActions(run.id)).find(action => action.toolName === "save_text_artifact");
  }, 65_000);
  assert.deepEqual(await env.client.listArtifacts(run.id), []);
  const reads = () => env.sql(
    "SELECT id, name FROM tool_calls WHERE run_id = ? AND status = 'complete' AND name IN ('read_file', 'list_files') ORDER BY rowid",
    run.id,
  );
  const approvedReads = reads();
  const windows = env.sql("SELECT 1 FROM agent_events WHERE run_id = ? AND type = 'window.switched'", run.id);
  assert(windows.length >= 2, `Expected two native rollovers before approval, observed ${windows.length}`);
  await env.restart();
  const resolution = { decision: "approve" };
  const receipt = await env.client.resolveAction(approval.id, resolution);
  await env.finish(run);
  assert((await env.client.runSteering(run.id)).some(item => item.id === steering.id && item.status === "received"));
  assert.deepEqual(await env.client.resolveAction(approval.id, resolution), receipt);
  const [file] = await env.client.listArtifacts(run.id);
  const content = await (await env.client.downloadArtifact(file.id)).text();
  assert.match(content, /A14/);
  assert.match(content, /S-48/);
  assert.match(content, /V-882/);
  assert.match(content, /975/);
  const rows = env.sql("SELECT name, status FROM tool_calls WHERE run_id = ?", run.id);
  const completed = rows.filter(row => row.status === "complete").map(row => row.name);
  assert(completed.includes("read_file") && completed.includes("list_files"));
  assert.equal(completed.filter(name => name === "save_text_artifact").length, 1);
  assert.deepEqual(reads(), approvedReads);
});

add("HX-68", "rolling summary reuse stays in the authorized application", pressureWindow, async (env, t) => {
  const marker = "OWNER-HISTORY-BP47";
  env.seed([[marker, marker], ...filler(8)]);
  const first = await env.finish(await env.send("Summarize the earlier archive notes."));
  const original = await env.client.runContext(first.id);
  assert(original.fragments.some(item => item.kind === "summary"));
  const count = env.calls.filter(call => call.kind === "compaction").length;
  const again = await env.finish(await env.send("Prepare a concise follow-up to the archive summary."));
  const reused = await env.client.runContext(again.id);
  assert(reused.fragments.some(item => item.kind === "summary"));
  assert.equal(env.calls.filter(call => call.kind === "compaction").length, count);
  const app = await env.client.createApplication("Summary receiver", ["bots"]);
  const user = await env.client.createUser("Summary receiver");
  const remote = env.clientFor(await env.client.issueAppCredential(app.id, user.id));
  await env.client.shareBot(env.bot.id, app.id, user.id);
  await assert.rejects(remote.runContext(again.id), { status: 404 });
  const conversation = await remote.createConversation(env.bot.id);
  const run = await remote.sendMessage(conversation.id, "Summarize only the archive notes in this conversation. If none are visible here, say so without searching other sessions.", randomUUID());
  assert.equal((await remote.waitForRun(run.id, undefined, AbortSignal.timeout(45_000))).state, "succeeded");
  assert(!JSON.stringify(env.calls.findLast(call => call.kind === "execution").messages).includes(marker));
  assert.deepEqual((await remote.runContext(run.id)).modelHistory.history ?? [], []);

  const catalog = await env.client.listModels();
  const alternative = summaryRoute(catalog, process.env.HYPERBOT_BASICS_SECOND_MODEL);
  await env.client.updateBot(env.bot.id, { modelId: alternative });
  let newCalls = env.calls.length;
  const changedModel = await env.finish(await env.send("Continue the archive summary using only the notes already provided in this chat. Do not search other sessions."));
  // Private checkpoints are portable across model routes within the same scope.
  const switched = await env.client.runContext(changedModel.id);
  assert.equal(switched.model?.id, alternative);
  assert.deepEqual(switched.fragments.find(item => item.kind === "summary"),
    original.fragments.find(item => item.kind === "summary"));
  assert(env.calls.slice(newCalls).some(call => call.kind === "execution" && call.model === alternative && call.status === 200));
  assert(!env.calls.slice(newCalls).some(call => call.kind === "compaction"));

  await env.setContextPolicy("2");
  await env.restart();
  newCalls = env.calls.length;
  const changedPolicy = await env.finish(await env.send("Summarize only the archive notes in this chat using the current strategy. Do not search other sessions."));
  const rebuilt = await env.client.runContext(changedPolicy.id);
  if (rebuilt.fallbackFrom) t.diagnostic(JSON.stringify(rebuildEvidence(env.calls.slice(newCalls), alternative)));
  assert.deepEqual(rebuilt.strategy, { id: original.strategy.id, version: "2" });
  assert.equal(rebuilt.model?.id, alternative);
  assert(env.calls.slice(newCalls).some(call => call.kind === "compaction" && call.model === alternative && call.status === 200));
  assert(rebuilt.fragments.some(fragment => fragment.kind === "summary"));
});

add("HX-69", "identical greetings share context policy with and without an attachment", { ...pressureWindow, browser: true }, async env => {
  env.seed(filler(8));
  let releasedAt;
  env.control.fault = async call => {
    if (call.kind === "compaction") {
      await sleep(1_500);
      releasedAt = Date.now();
    }
    return false;
  };
  const plain = await env.finish(await env.send(greeting, { ui: true }));
  const first = submittedExecution(env.calls, 0, greeting);
  assert.equal(first.thinking, "enabled");
  assert(first.at >= releasedAt);
  const policy = (await env.client.runContext(plain.id)).strategy;
  assert.equal(policy.id, "agent-core-full-compact");
  await env.page.locator("#attachment-picker").setInputFiles({
    name: "handover.txt", mimeType: "text/plain", buffer: Buffer.from(`Handover record ${tokenText}.`),
  });
  await env.page.getByRole("button", { name: "Remove reference handover.txt" }).waitFor();
  const attachedStart = env.calls.length;
  const attached = await env.send(greeting, { ui: true });
  await env.finish(attached);
  assert.deepEqual((await env.client.runContext(attached.id)).strategy, policy);
  assert(env.calls.some(call => call.kind === "compaction" && call.status === 200));
  const main = submittedExecution(env.calls, attachedStart, greeting);
  assert.equal(main.thinking, "enabled");
  assert(main.at >= releasedAt);
  assert.equal(main.context.input_artifacts[0].name, "handover.txt");
  const followup = "你好，接着整理上次的交接。请从上次上传的交接文件中找出记录编号，只回复编号。";
  const continuedStart = env.calls.length;
  const continued = await env.finish(await env.send(followup, { ui: true }));
  submittedExecution(env.calls, continuedStart, followup);
  assert.equal(continued.output.trim(), tokenText);
  assert.equal((await env.client.runContext(continued.id)).strategy.id, "agent-core-full-compact");
});

add("HX-70", "live opening, approval and reload keep a single final artifact", { browser: true }, async env => {
  await env.client.setBotTool(env.bot.id, "save_text_artifact", true);
  const release = Promise.withResolvers();
  let hold = true;
  env.control.fault = async call => {
    if (hold && call.kind === "execution") await release.promise;
    return false;
  };
  const page = env.page;
  const prompt = "Review and compare the two complete records supplied here: A14 pending, owner Release, awaiting signoff; A15 closed, owner Operations, resolved with check C25. These are all the available inputs for a short two-row report. Save an editable Markdown report as risks.md. Call save_text_artifact with name risks.md, format markdown, and text containing both risk entries. This call creates the approval card. Do not send a final reply until the tool returns.";
  const run = await env.send(prompt, { ui: true });
  const observer = env.secondClient();
  const events = [];
  const eventStream = (async () => {
    for await (const event of observer.events(run.id, 0, AbortSignal.timeout(50_000))) events.push(event);
  })();
  void eventStream.catch(() => {});
  let opening;
  try {
    const preview = page.locator("[data-stream-output]").filter({ hasText: /\S/ });
    await preview.waitFor();
    opening = (await preview.textContent()).trim();
    assert.equal(await preview.count(), 1);
    assert(env.calls.some(call => call.kind === "opening" && call.status === 200));
    await page.context().setOffline(true);
    await sleep(900);
    await page.context().setOffline(false);
  } finally {
    hold = false;
    release.resolve();
  }
  const button = target => target.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" });
  await eventually(async () => {
    const current = await env.client.getRun(run.id);
    assert(!["succeeded", "interrupted", "failed", "cancelled"].includes(current.state),
      JSON.stringify({ state: current.state, error: current.error, output: current.output }));
    return (await env.client.listActions(run.id)).find(action => action.toolName === "save_text_artifact");
  });
  await button(page).waitFor();
  await page.context().setOffline(true);
  await sleep(900);
  await page.context().setOffline(false);
  await page.reload();
  await button(page).waitFor();
  const otherPage = await page.context().newPage();
  await otherPage.goto(env.chatUrl);
  await button(otherPage).click();
  await otherPage.close();
  await env.finish(run);
  await eventStream;
  assert(events.length > 0);
  const files = await env.client.listArtifacts(run.id);
  assert.deepEqual(files.map(file => file.name), ["risks.md"]);
  const report = await (await env.client.downloadArtifact(files[0].id)).text();
  assert.match(report, /A14/);
  assert.match(report, /A15/);
  const messages = await env.client.conversationMessages(env.conversation.id);
  assert.equal(messages.filter(message => message.runId === run.id).length, 1);
  assert(!messages.some(message => message.text.trim() === opening));
  await page.getByText("risks.md", { exact: true }).first().waitFor();
});

add("HX-71", "opening failure and model budget preserve the main call", {}, async (env, t) => {
  for (const fault of ["timeout", "rate-limited"]) {
    const start = env.calls.length;
    env.control.fault = async (call, _req, res) => {
      if (call.kind === "execution") await sleep(fault === "timeout" ? 6000 : 2200);
      if (call.kind !== "opening") return false;
      call.fault = fault;
      if (fault === "timeout") await sleep(5_000);
      if (!res.destroyed) res.writeHead(429).end();
      return true;
    };
    // Exercise the long-input preview path even when the opening provider fails.
    const run = await env.send(`Compare the complete records for this ${fault} scenario using only this message. `
      + "Q36 approved. Q37 declined. The release manager needs to know which change may be deployed. "
      + "Use the recorded decisions as final and include the approved identifier so the manager can find it. "
      + "State the approved change in a short complete sentence.");
    const result = await env.finish(run);
    assert.match(result.output, /Q36/);
    const calls = env.calls.slice(start);
    assert(calls.some(call => call.kind === "opening" && call.fault === fault));
    assert(calls.some(call => call.kind === "execution" && call.status === 200));
    assert(calls.filter(call => call.kind === "opening").length <= 3);
    const usage = await env.client.runUsage(run.id);
    assert(usage.totals.calls >= 2);
  }

  const capped = await setup(t, "HX-71-cap", { cap: 1, capPeriod: "day", browser: true });
  const result = await capped.finish(await capped.send(oneCallReleaseTask));
  assert.match(result.output, /Q36/);
  assert.deepEqual(capped.calls.map(call => call.kind), ["execution"]);
  assert.deepEqual(capped.calls[0].requested ?? [], []);
  assert.equal((await capped.client.runUsage(result.id)).totals.calls, 1);
  const denied = await capped.finish(await capped.send("核对本次发布记录并给出结论。", { ui: true }), "failed");
  assert.equal(denied.error, "model_budget_exceeded");
  assert.equal(denied.output, null);
  assert.equal(capped.calls.length, 1);
  await capped.page.getByText("This task reached a model usage limit.", { exact: false }).waitFor();
  await sleep(1_500);
});

add("HX-72", "strict output and cancellation isolate a delayed reply", { browser: true }, async env => {
  const page = env.page;
  const before = env.calls.length;
  const final = await env.finish(await env.send(releaseLabelRequest("Published", "REL-682"), { ui: true }));
  assert.equal(final.output.trim(), "REL-682");
  assert(!env.calls.slice(before).some(call => call.kind === "opening"));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  env.control.beforePipe = async (call, stream) => {
    if (String(call.input).includes("OLD-298") && call.kind === "execution") {
      assert.equal(call.status, 200);
      if (!stream.readableLength) await once(stream, "readable", { signal: AbortSignal.timeout(15_000) });
      assert(stream.readableLength > 0);
      call.bufferedBytes = stream.readableLength;
      entered.resolve();
      await release.promise;
    }
  };
  const observer = env.secondClient();
  const old = await env.send(releaseLabelRequest("Staged", "OLD-298"), { ui: true });
  let replacement;
  try {
    await Promise.race([entered.promise, sleep(25_000, undefined, { ref: false }).then(() => assert.fail("Delayed call not received"))]);
    await page.locator(`#stop-message[data-id="${old.id}"]`).click();
    await env.finish(old, "cancelled");
    replacement = await env.send(
      releaseLabelRequest("Current", "NEW-337"),
      { ui: true },
    );
  } finally { release.resolve(); }
  const current = await env.finish(replacement);
  // Live models sometimes append commentary; the strict contract is the label on the first line
  // and that cancelled OLD-298 text never lands in the replacement turn.
  const label = value => value.trim().split(/\r?\n+/).find(Boolean);
  assert.equal(label(current.output), "NEW-337");
  assert.equal((await observer.getRun(old.id)).state, "cancelled");
  assert.equal((await observer.getRun(old.id)).output, null);
  assert.equal(label((await observer.getRun(current.id)).output), "NEW-337");
  await page.getByText("NEW-337", { exact: true }).waitFor();
  assert.equal(await page.getByText("OLD-298", { exact: true }).count(), 0);
});

add("HX-73", "recall and apply a buried Bot preference in a new conversation", { browser: true }, async env => {
  const marker = `LARK-${randomUUID().slice(0, 8)}`;
  const preference = `The cobalt release brief uses the signature ${marker}.`;
  await env.finish(await env.send(`Remember: ${preference}`, { ui: true }));
  // Explicit commands save synchronously, independently of automatic extraction.
  assert((await env.client.listMemories(env.bot.id)).some(entry => entry.text === preference),
    "The private Chat command must persist the signature before the archive is populated");
  for (const note of archiveNotes) await env.client.addMemory(env.bot.id, note);

  async function check(chatId, ui) {
    const before = env.calls.length;
    const run = await env.finish(await env.send(signatureRequest, { chatId, ui }));
    const first = submittedExecution(env.calls, before, signatureRequest);
    assert(!JSON.stringify(first.messages).includes(marker),
      "The new conversation must recover the signature through active search");
    assert((await env.client.runContext(run.id)).memoryRecall.selectedCount > 0);
    const calls = env.sql("SELECT name, status, content FROM tool_calls WHERE run_id = ? AND name = 'search_bot_memory'", run.id);
    const hits = calls.filter(call => call.status === "complete").map(call => JSON.parse(call.content).matches);
    assert(hits.some(matches => matches.some(hit => hit.text.includes(marker))),
      JSON.stringify({ ui, searches: calls.length, completed: hits.length, matchCounts: hits.map(matches => matches.length) }));
    assert.equal(run.output.trim(), marker);
  }

  const next = await env.client.createConversation(env.bot.id);
  await env.page.goto(env.chatUrl.replace(env.conversation.id, next.id));
  await check(next.id, true);
  await env.page.getByText(marker, { exact: true }).waitFor();
  await check((await env.client.createConversation(env.bot.id)).id, false);
});
