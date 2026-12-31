import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { channelAdapters, KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { ToolRegistry } from "../../packages/execution/dist/tools.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { telegramChannel } from "../../packages/channel-telegram/dist/index.js";
import { testDirectory } from "../support/process.mjs";

test("Telegram webhook to SDK run to private delivery with retries, approvals and revocation", { timeout: 25000 }, async t => {
  const store = new Store(":memory:");
  let calls = 0, writes = 0, offline = true;
  const sent = [];
  const token = "local-channel-owner-token";
  const name = "fixture_write";
  const app = createApi({ store, token, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: {
      execute: async ({ runId, input }) => {
        calls++;
        if (input === "hello") return { protocol: 1, runId, output: "ready" };
        return { protocol: 1, runId, continuation: "pause", tools: [
          { interruptId: "action", callId: "call", name, parameters: {} }] };
      },
      resume: async runId => ({ protocol: 1, runId, output: "finished" }),
    },
    tools: new ToolRegistry([{ definitions: () => [{ name, version: "1", description: "Test dispatch",
      effect: "write", parameters: { type: "object", properties: {}, additionalProperties: false } }],
      async execute() { writes++; return { content: "ok" }; } }]),
  });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ port: 0, host: "127.0.0.1" }), token);
  const bot = await client.createBot("Channel", "Test");
  await client.setBotTool(bot.id, name, true);
  const conversation = await client.createConversation(bot.id);
  const webhookSecret = "fixture-only-webhook-token";
  let mounted;
  const options = { mount: adapter => { mounted = adapter; return () => { mounted = undefined; }; },
    file: (await testDirectory(t, "channel-")) + "/outbox.sqlite", client, botToken: "12:test", webhookSecret,
    pairing: { id: "link", botId: bot.id, conversationId: conversation.id, userId: (await client.currentUser()).id,
      peer: "42", receive: true, sendAsUser: false }, pollMs: 60000,
    transport: async (_, { body }) => {
      if (offline) throw Error("offline");
      assert.equal(body.get("chat_id"), "42");
      sent.push({ text: body.get("text"), buttons: JSON.parse(body.get("reply_markup"))?.inline_keyboard[0] });
      return Response.json({ ok: true });
    } };
  let host = await activatePlugins([telegramChannel(options)]);
  t.after(() => host.close());
  const adapter = () => host.collect(channelAdapters)[0].value;
  assert.equal(mounted, adapter());
  const receive = (update_id, text, data, peer = 42) => {
    const from = { id: peer, is_bot: false };
    const message = { text, date: Math.floor(Date.now() / 1000), from, chat: { id: peer, type: "private" } };
    return adapter().receive(new Request("https://local.invalid/", { method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
      body: JSON.stringify({ update_id, ...data ? { callback_query: { message, from, data } } : { message } }) }));
  };
  async function until(f) {
    for (let i = 0; i < 100; i++) {
      await adapter().flush();
      if (f()) return;
      await sleep(30);
    }
    assert.fail("Expected delivery");
  }
  assert.equal(await receive(0, "hello", null, 43), "rejected");
  assert.equal(await receive(1, "hello"), "accepted");
  await assert.rejects(until(() => false), /delivery unavailable/);
  await host.close();
  assert.equal(mounted, undefined);
  offline = false;
  host = await activatePlugins([telegramChannel(options)]);
  assert.equal(await receive(1, "hello"), "duplicate");
  await until(() => sent.length === 1);
  assert.equal(sent[0].text, "ready");
  assert.equal(calls, 1);
  for (const [i, decision] of ["Approve", "Deny"].entries()) {
    await receive(10 + i, "write");
    await until(() => !!sent.at(-1)?.buttons);
    const data = sent.at(-1).buttons.find(button => button.text === decision).callback_data;
    assert.equal(await receive(20 + i, "", data, 43), "rejected");
    assert.equal(await receive(20 + i, "", data), "accepted");
    assert.equal(await receive(20 + i, "", data), "duplicate");
    await until(() => sent.at(-1).text === "finished");
  }
  assert.equal(writes, 1);
  await receive(30, "write");
  await until(() => !!sent.at(-1)?.buttons);
  adapter().revoke("link");
  assert.equal(await receive(31, "", sent.at(-1).buttons[0].callback_data), "rejected");
  assert.equal(await receive(32, "hello"), "rejected");
  assert.equal(calls, 4);
  assert.equal(writes, 1);
});

test("separate pairings drain outstanding requests before disposing their receipts", async () => {
  const started = Promise.withResolvers();
  const signals = new Set();
  const client = { currentUser: signal => new Promise(resolve => {
    signals.add(signal);
    if (signals.size === 2) started.resolve();
    signal.addEventListener("abort", () => resolve({ id: "owner" }), { once: true });
  }) };
  const host = await activatePlugins(["first", "second"].map(id => telegramChannel({
    client, file: ":memory:", webhookSecret: id.repeat(6), botToken: "12:test",
    pairing: { id, botId: "bot", conversationId: "chat", userId: "owner", peer: "42", receive: true },
  })));
  const [a, b] = host.collect(channelAdapters);
  assert.notEqual(a.value.id, b.value.id);
  const pending = Promise.all([a.value.flush(), b.value.flush()]);
  await started.promise;
  await host.close();
  await pending;
  assert.equal(signals.size, 2);
  for (const signal of signals) assert(signal.aborted);
});
