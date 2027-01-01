import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { ToolRegistry } from "../../packages/execution/dist/tools.js";
import { LocalTextTools } from "../../packages/execution/dist/tools.js";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

const token = "ask-user-custom-answer-fixture";

async function fixture(t) {
  const store = new Store(":memory:");
  const resumed = [];
  const pending = (runId, name, parameters) => ({ protocol: 1, runId, continuation: "question",
    tools: [{ name, parameters, callId: "question", interruptId: "question" }] });
  const api = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(), logger: false,
    runtime: {
      async execute({ runId, input }) {
        const questions = {
          "Ask open choice": { question: "Which format?", options: ["Text", "Markdown"] },
          "Ask explicit open choice": { question: "Which format?", options: ["Text", "Markdown"], allowOther: true },
          "Ask closed choice": { question: "Which format?", options: ["Text", "Markdown"], allowOther: false },
          "Ask free text": { question: "What should I name the report?" },
        };
        return questions[input] ? pending(runId, "ask_user", questions[input]) : { protocol: 1, runId, output: "Done" };
      },
      async resume(runId, _continuation, [result]) {
        resumed.push(result.content);
        return { protocol: 1, runId, output: `Tool result: ${result.content}` };
      },
    } });
  t.after(() => api.close());
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const bot = await client.createBot("Writer", "Ask before writing.", { enabledTools: ["ask_user"] });
  const ask = async (input, chat) => {
    const run = chat ? await client.sendMessage(chat.id, input, randomUUID()) : await client.createRun(bot.id, input, randomUUID());
    const wait = AbortSignal.timeout(10_000);
    while (true) {
      const [action] = await client.listActions(run.id);
      if (action) return { run, action };
      const state = (await client.getRun(run.id)).state;
      if (["failed", "interrupted", "succeeded", "cancelled"].includes(state)) assert.fail(`Run reached ${state} before asking`);
      await sleep(25, undefined, { signal: wait });
    }
  };
  return { client, ask, resumed, bot, store };
}

const rejected = { status: 400, code: "invalid_action_response" };

test("ask_user schema accepts an optional allowOther flag", () => {
  const registry = new ToolRegistry([new LocalTextTools()]);
  const offer = registry.definitions().find(({ name }) => name === "ask_user");
  assert(offer, "ask_user is registered");
  assert.equal(offer.parameters.properties.allowOther.type, "boolean");
  assert.match(offer.description, /custom answer/);
});

test("ask_user with options accepts a custom free-text answer by default and resumes with it", async (t) => {
  const { client, ask, resumed } = await fixture(t);
  for (const input of ["Ask open choice", "Ask explicit open choice"]) {
    const { run, action } = await ask(input);
    assert.deepEqual(action.parameters.options, ["Text", "Markdown"]);
    for (const text of ["", "   "]) {
      await assert.rejects(client.resolveAction(action.id, { decision: "answer", text }), rejected);
    }
    await assert.rejects(client.resolveAction(action.id, { decision: "answer", text: "x".repeat(2001) }), rejected);
    const custom = "  HTML with a table of contents  ";
    const answered = await client.resolveAction(action.id, { decision: "answer", text: custom });
    assert.equal(answered.status, "answered");
    assert.deepEqual(answered.resolution, { decision: "answer", text: custom.trim() });
    const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
    assert.equal(done.state, "succeeded");
    assert.match(done.output, /HTML with a table of contents/);
    assert.match(resumed.at(-1), /HTML with a table of contents/);
  }
  // A preset choice still works when custom answers are allowed.
  const { run, action } = await ask("Ask open choice");
  await client.resolveAction(action.id, { decision: "answer", text: "Markdown" });
  assert.match((await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000))).output, /Markdown/);
});

test("ask_user with allowOther false keeps the closed choice list", async (t) => {
  const { client, ask } = await fixture(t);
  const { run, action } = await ask("Ask closed choice");
  assert.equal(action.parameters.allowOther, false);
  await assert.rejects(client.resolveAction(action.id, { decision: "answer", text: "HTML" }), rejected);
  await assert.rejects(client.resolveAction(action.id, { decision: "answer", text: "markdown" }), rejected);
  assert.equal((await client.listActions(run.id))[0].status, "pending");
  await client.resolveAction(action.id, { decision: "answer", text: "Text" });
  assert.match((await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000))).output, /Text/);
});

test("free-text-only ask_user prompts still accept any answer", async (t) => {
  const { client, ask } = await fixture(t);
  const { run, action } = await ask("Ask free text");
  await client.resolveAction(action.id, { decision: "answer", text: "Quarterly report" });
  assert.match((await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000))).output, /Quarterly report/);
});

test("composer answers exactly once and preserves the original message and receipt", async t => {
  const { client, ask, resumed, bot } = await fixture(t);
  const chat = await client.createConversation(bot.id);
  for (const prompt of ["Ask free text", "Ask open choice", "Ask explicit open choice"]) {
    const { run } = await ask(prompt, chat);
    const input = randomUUID(), key = randomUUID();
    const send = () => client.postMessage(chat.id, { input, steerIfActive: false }, key);
    const result = await send();
    assert.deepEqual(result.runs.map(r => r.id), [run.id]);
    assert.match((await client.waitForRun(run.id, undefined, AbortSignal.timeout(10000))).output, new RegExp(input));
    assert.deepEqual((await send()).message, result.message);
    assert.equal((await client.sendMessage(chat.id, input, key)).id, run.id);
    await assert.rejects(client.sendMessage(chat.id, "different", key), { status: 409 });
    assert.equal((await client.conversationMessages(chat.id)).filter(m => m.text === input).length, 1);
  }
  assert.equal(resumed.length, 3);
});

test("explicit decisions and quoted messages never become composer answers", async t => {
  const { client, ask, bot, store } = await fixture(t);
  const chat = await client.createConversation(bot.id);
  const { run, action } = await ask("Ask open choice", chat);
  const get = store.actions.get.bind(store.actions);
  for (const [kind, toolName] of [["approval", "ask_user"], ["takeover", "computer_request_takeover"],
    ["clarification", "request_connector"], ["clarification", "request_gmail_search"]]) {
    store.actions.get = id => id === action.id ? { ...get(id), kind, toolName } : get(id);
    assert.equal((await client.sendMessage(chat.id, "yes", randomUUID())).state, "queued");
  }
  store.actions.get = get;
  const [first] = await client.conversationMessages(chat.id);
  const quoted = await client.postMessage(chat.id, { input: "yes", replyToMessageId: first.id }, randomUUID());
  assert.equal(quoted.runs[0].state, "queued");
  assert.equal((await client.listActions(run.id))[0].status, "pending");
  const other = await client.createConversation(bot.id);
  const closed = await ask("Ask closed choice", other);
  assert.equal((await client.sendMessage(other.id, "Text", randomUUID())).state, "queued");
  assert.equal((await client.listActions(closed.run.id))[0].status, "pending");
});

test("private answers bind the displayed question, with status and explicit queue kept separate", async t => {
  const { client, bot, ask, resumed } = await fixture(t);
  const chat = await client.createConversation(bot.id);
  const { run, action } = await ask("Ask free text", chat);
  const dispatch = (input, answerToActionId, key = randomUUID()) =>
    client.postMessage(chat.id, { input, answerToActionId, steerIfActive: !!answerToActionId }, key);
  const control = (control, answerToActionId, key = randomUUID()) =>
    client.postMessage(chat.id, { input: "", control, answerToActionId }, key);
  await assert.rejects(control("cancel", randomUUID()), { status: 409, code: "action_unavailable" });
  const statusKey = randomUUID();
  const status = await control("status", action.id, statusKey);
  assert.equal((await control("status", action.id, statusKey)).message.id, status.message.id);
  await assert.rejects(control("status", randomUUID(), statusKey), { status: 409, code: "idempotency_conflict" });
  await assert.rejects(dispatch("/status", null, statusKey), { status: 409, code: "idempotency_conflict" });
  assert.match(status.reply.text, /waiting on your reply/);
  assert.deepEqual(status.runs, []);
  const queued = await dispatch("Separate request", null);
  assert.equal(queued.runs[0].state, "queued");
  await assert.rejects(dispatch("Wrong request", randomUUID()), { status: 409 });
  assert.equal((await client.listActions(run.id))[0].status, "pending");
  const key = randomUUID();
  const answer = await dispatch("cancel", action.id, key);
  assert.equal(answer.runs[0].id, run.id);
  assert.match((await client.waitForRun(run.id, undefined, AbortSignal.timeout(8000))).output, /cancel/);
  assert.equal((await dispatch("cancel", action.id, key)).message.id, action.id);
  assert.equal(resumed.length, 1);
});
