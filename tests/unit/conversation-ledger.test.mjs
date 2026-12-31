import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { ledger } from "../../packages/persistence/dist/conversation-ledger.js";
import { Store } from "../../packages/persistence/dist/store.js";

test("closing a replacement cannot revive the superseded correction", () => {
  const entries = ledger(["/constraint format: JSON", "/correction format: CSV", "/question date: Which day?",
    "/resolve format: delivered"].map((text, i) => ({ text, origin: String(i) })));
  assert.deepEqual(entries.map(e => [e.origin, e.closedBy, e.reason]),
    [["0", "1", "superseded"], ["1", "3", "delivered"], ["2", undefined, undefined]]);
});

test("a constraint outside the history window survives restart, delegation and isolation", { timeout: 60_000 }, async t => {
  let chat, other, peer;
  const observed = [];
  const { client, boot } = await nativeProduct(t, body => {
    const { context, call, results } = modelTurn(body);
    const input = context.current_request;
    observed.push(input);
    if (input.startsWith("Delegate") && !results.length) return call("start", "spawn_agent", { name: "reader", task: "Read." });
    if (input.startsWith("Delegate") && results.length === 1) return call("wait", "wait_agent", { name: "reader" });
    return answer(input.includes("CSV-ONLY") ? "a,b" : "plain");
  }, {
    async configure({ database }) {
      const store = new Store(database);
      try {
        const bot = store.createBot("Writer", "Follow formatting constraints.");
        chat = store.createConversation(bot.id, localAdmin.userId);
        other = store.createConversation(bot.id, localAdmin.userId);
        peer = store.createConversation(store.createBot("Peer", "Be brief.").id, localAdmin.userId);
        for (const text of ["/constraint format: CSV-ONLY", ...Array(33).fill("Ordinary update")]) {
          const { run } = store.enqueue(bot.id, chat.id, text, randomUUID(), localAdmin);
          const lease = store.claim();
          store.finish(run.id, "succeeded", "OK", null);
          store.releaseRunLease(lease);
        }
      } finally { store.close(); }
    },
  });
  const send = async (api, conversation, text) => {
    const run = await api.sendMessage(conversation.id, text, randomUUID());
    return api.waitForRun(run.id, undefined, t.signal);
  };
  const root = await send(client, chat, "Delegate the task");
  assert.equal(root.output, "a,b");
  assert.doesNotMatch(JSON.stringify((await client.runContext(root.id)).modelHistory), /CSV-ONLY/);
  assert(observed.some(input => input.includes("private research") && input.includes("CSV-ONLY")));
  const { client: next } = await boot();
  assert.equal((await send(next, chat, "Repeat")).output, "a,b");
  assert.equal((await send(next, other, "Repeat")).output, "plain");
  assert.equal((await send(next, peer, "Repeat")).output, "plain");
  await send(next, chat, "/resolve format: finished");
  assert.equal((await send(next, chat, "Repeat")).output, "plain");
});

test("a group handoff carries the sender's shared constraint into the receiving Bot task", { timeout: 45_000 }, async t => {
  let editor;
  const received = [];
  const { client } = await nativeProduct(t, body => {
    if (JSON.stringify(body.messages).includes("ignore|respond|intervene")) {
      return answer(JSON.stringify({ decision: "ignore", effort: "quick", reason: "Explicit mention" }));
    }
    const { context, results, call } = modelTurn(body);
    if (context.current_request.startsWith("Draft")) {
      received.push(context.current_request);
      return answer("Ready");
    }
    if (!results.length && body.tools?.some(t => t.function.name === "delegate")) {
      return call("pass", "delegate", { bot_id: editor.id, instruction: "Draft", summary: "Shared report", artifact_ids: [] });
    }
    return answer("OK");
  });
  const group = await client.createGroup("Shared");
  const author = await client.createBot("Author", "Delegate.");
  editor = await client.createBot("Editor", "Draft.");
  for (const bot of [author, editor]) await client.addGroupMember(group.id, "bot", bot.id);
  const { runs: [run] } = await client.postGroupMessage(group.id, {
    input: "/constraint format: CSV-ONLY", mentionedBotIds: [author.id], handoffBotId: editor.id,
  }, randomUUID());
  const result = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(result.state, "succeeded", result.error);
  assert.match(received[0], /CSV-ONLY/);
});
