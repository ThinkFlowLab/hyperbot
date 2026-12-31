import { ToolResultPages } from "../../packages/execution/dist/tool-results.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { ComposioProvider } from "../../packages/composio/dist/gateway.js";
import { Store } from "../../packages/persistence/dist/store.js";

test("private scheduled apps pin accounts, verify reads and require separate approval for each write", async t => {
  const store = new Store(":memory:");
  const token = randomUUID();
  let callback, remote, request, offered, scope, verified = true, result = "Delivered";
  const calls = [];
  const read = "MAIL_LIST", write = "MAIL_SEND";
  const transport = {
    async resolveToolkitAuth() { return "ac_test"; },
    async link(_, __, url) {
      callback = new URL(url);
      remote = "ca_" + randomUUID();
      return { remoteId: remote, url: "https://connect.example/mail" };
    },
    async isActive() { return true; },
    async disableAccount() {},
    async listToolkits() { return ["mail", "other"].map(slug => ({ slug, name: slug })); },
    async listToolkitTools() { return [read, write]; },
    async loadTool(slug) {
      return { toolkit: "mail", description: slug, readOnlyHint: verified && slug === read,
        parameters: { type: "object", properties: {}, additionalProperties: false } };
    },
    async execute(account, slug, input, signal, allowed) {
      assert(allowed());
      calls.push(slug);
      return result;
    },
  };
  const connector = new ComposioProvider(store, transport, new Map(), new URL("https://example.test"), undefined, undefined, true);
  const app = createApi({ store, token, connector, logger: false, scopedToolProviders: [new ToolResultPages(store)], memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: {
      async execute({ runId, tools }) {
        scope = store.toolScope(runId);
        offered = tools.map(t => t.name);
        if (!offered.includes(request.name)) return { protocol: 1, runId, output: "Unavailable" };
        return { protocol: 1, runId, continuation: "fixture", tools: [{ ...request, interruptId: "pause", callId: "get" }] };
      },
      async resume(runId, _, replies) { return { protocol: 1, runId, output: replies[0].content }; },
    } });
  t.after(() => app.close());
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const c = new HyperbotClient(base, token);
  const bot = await c.createBot("Reader", "Summarize.");
  const chat = await c.createConversation(bot.id);
  async function connect(slug) {
    const link = await c.connectToolkit(slug);
    callback.searchParams.set("connected_account_id", remote);
    callback.searchParams.set("status", "success");
    assert.equal((await fetch(new URL(callback.pathname + callback.search, base))).status, 200);
    return (await c.connectionLinkStatus(link.id)).connectionId;
  }
  const id = await connect("mail");
  await connect("other");
  const spec = { name: "Daily brief", botId: bot.id, conversationId: chat.id, instruction: "Read only.",
    startAtLocal: "2039-01-01T08:00", cadence: "daily", timeZone: "UTC" };
  const schedule = await c.createSchedule(spec);
  const wait = runId => c.waitForRun(runId, undefined, AbortSignal.timeout(5000));
  const run = async (name, parameters, scheduleId = schedule.id) => {
    request = { name, parameters };
    return (await c.runScheduleNow(scheduleId, randomUUID())).runId;
  };
  const query = { slug: read, arguments: {} };
  const ask = async () => (await wait(await run("read_mail_tool", query))).output;
  assert.equal(await ask(), "Unavailable");
  const old = scope;
  for (const readApps of [["mail", "mail"], ["absent"], "mail"]) {
    await assert.rejects(c.updateSchedule(schedule.id, { readApps }), { status: 403 });
  }
  await assert.rejects(c.createSchedule({ ...spec, conversationId: undefined, readApps: ["mail"] }), { status: 403 });
  assert.deepEqual((await c.updateSchedule(schedule.id, { readApps: ["mail"] })).readApps, ["mail"]);
  assert(!connector.definitions(old).some(t => t.definition.name === "read_mail_tool"));
  assert.equal(await ask(), "Delivered");
  assert.deepEqual(calls, [read]);
  assert(!offered.some(n => ["list_connectors", "request_connector", "read_other_tool"].includes(n)));
  for (const change of [{ triggerSource: "webhook" }, { groupId: "team" }, { appId: "other" }, { botId: "other" }]) {
    assert(!connector.definitions({ ...scope, ...change }).some(t => t.definition.name === "read_mail_tool"));
  }
  verified = false;
  assert.match(JSON.parse(await ask()).upstream_reason, /read-only/);
  assert.deepEqual(calls, [read]);
  verified = true;
  const schema = await wait(await run("find_mail_tools", { query: write }));
  assert.equal(JSON.parse(schema.output).callWith, "use_mail_tool");
  for (const decision of ["deny", "approve"]) {
    const runId = await run("use_mail_tool", { slug: write, arguments: {} });
    let action;
    const signal = AbortSignal.timeout(5000);
    while (!(action = (await c.listActions(runId))[0])) await sleep(20, undefined, { signal });
    assert.equal(action.status, "pending");
    assert.equal(action.connectionId, id);
    assert.deepEqual(calls, [read]);
    await c.resolveAction(action.id, { decision });
    await wait(runId);
  }
  assert.deepEqual(calls, [read, write]);
  result = "A".repeat(50000) + "tail evidence";
  const page = JSON.parse(await ask());
  assert.equal(page.status, "partial");
  assert(page.result_id && page.next_offset > 0);
  const prior = scope;
  await c.updateSchedule(schedule.id, { readApps: [] });
  assert.equal(await ask(), "Unavailable");
  await c.updateSchedule(schedule.id, { readApps: ["mail"] });
  assert(!connector.definitions(prior).some(t => t.definition.name === "read_mail_tool"));
  const created = await c.createSchedule({ ...spec, readApps: ["mail"] });
  const due = Date.parse("2039-01-01T08:00Z");
  const tick = store.processScheduledRun(created.id, due, due - 1000);
  assert.equal(tick.status, "enqueued");
  assert(store.schedules.apps.allows({ ...prior, runId: tick.runId }, id));
  await c.revokeConnection(id);
  const blocked = await c.runScheduleNow(schedule.id, randomUUID());
  assert.equal(blocked.status, "authorization_revoked");
  assert.equal(blocked.runId, null);
  await connect("mail");
  assert.equal((await c.runScheduleNow(schedule.id, randomUUID())).status, "authorization_revoked");
  const now = Date.parse("2039-01-01T08:00Z");
  assert.equal(store.processScheduledRun(schedule.id, now, now - 1000).status, "authorization_revoked");
});
