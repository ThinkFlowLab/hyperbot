import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import test from "node:test";
import { answer, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { usageProfile } from "../support/usage.mjs";
import { writeProfile } from "../support/profiles.mjs";

async function setup(t, count, respond, { route = "small", dedicated, output, cap, auxiliary, sandbox } = {}) {
  let chat, bot, database;
  const helpers = [], main = [];
  const stack = await nativeProduct(t, body => {
    const text = body.messages.map(m => m.content).join("\n");
    if (text.includes("Respond with TEXT ONLY")) {
      helpers.push({ model: body.model, text, cap: body.max_tokens });
      return respond(text, helpers.length, body.max_tokens);
    }
    main.push({ model: body.model, text });
    return answer("Ready");
  }, { workerEnv: { HYPERBOT_MODEL: route },
    models: ["small", "deepseek-flash", "wide", "wide-2"].map(id => ({ id, context_window: id.startsWith("wide") ? 1048576 : 8192 })),
    async configure(options) {
      database = options.database;
      const store = new Store(database);
      try {
        bot = store.createBot("Analyst", "Keep project references.");
        chat = store.createConversation(bot.id, localAdmin.userId);
        for (let i = 0; i < count; i++) {
          const note = i ? "Update " + i : "START-SRC, project code Q89";
          const { run } = store.enqueue(bot.id, chat.id, note, randomUUID(), localAdmin);
          const lease = store.claim();
          store.finish(run.id, "succeeded", output?.(i) ?? "x".repeat(count > 1000 ? (i < 5 ? 1200 : 20) : 8000), null);
          store.releaseRunLease(lease);
        }
      } finally { store.close(); }
      if (cap) {
        const profile = await usageProfile(options.directory, { server: [{ period: "attempt", calls: cap }] });
        if (!sandbox) return { HYPERBOT_PROFILE: profile };
        // Exercise the installed-image menu without launching a container.
        const cli = join(options.directory, "docker");
        await writeFile(cli, `#!/bin/sh
[ "$1 $2" = "image inspect" ] || exit 1
echo sha256:${"a".repeat(64)}
`, { mode: 0o700 });
        return { HYPERBOT_DOCKER_COMMAND: cli, HYPERBOT_PROFILE: profile };
      }
      if (auxiliary) {
        const path = join(options.directory, "auxiliary.mjs");
        await writeFile(path, `import { auxiliaryModelsPlugin } from ${JSON.stringify(new URL("../../packages/execution/dist/index.js", import.meta.url).href)};
          export default {apiVersion:1,id:"helper",version:"1",plugins:[auxiliaryModelsPlugin(${JSON.stringify(auxiliary)})]};`);
        return { HYPERBOT_PROFILE: await writeProfile(options.directory, [path], [], "minimal") };
      }
      if (!dedicated) return { HYPERBOT_PROFILE: "minimal" };
      const path = join(options.directory, "summary.mjs");
      await writeFile(path, `import { nativeHistoryPlugin } from ${JSON.stringify(new URL("../../packages/agent-core/dist/index.js", import.meta.url).href)};
        export default {apiVersion:1,id:"summary",version:"1",plugins:[nativeHistoryPlugin(${JSON.stringify(dedicated)})]};`);
      return { HYPERBOT_PROFILE: await writeProfile(options.directory, [path], [], "minimal") };
    },
  });
  async function send(client = stack.client) {
    const run = await client.sendMessage(chat.id, "Continue reading.", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
    return client.runContext(run.id);
  }
  function query(sql) {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return db.prepare(sql).get(); } finally { db.close(); }
  }
  return { stack, helpers, main, send, query, bot, database };
}

const keep = text => answer(text.includes("Q89") ? "Project code Q89" : "Missing");

test("rolling summaries use a validated helper route and bill the actual model", { timeout: 35000 }, async t => {
  for (const id of ["deepseek-flash", "not-in-catalog"]) {
    const { helpers, main, send, query } = await setup(t, 12, keep, { auxiliary: { compactionFallback: id } });
    await send();
    assert(helpers.length > 0);
    const expected = id === "deepseek-flash" ? id : "small";
    assert.deepEqual([...new Set(helpers.map(h => h.model))], [expected]);
    assert.equal(main.at(-1).model, "small");
    assert.equal(query(`SELECT count(*) AS n FROM agent_model_calls WHERE purpose='context_compaction'
      AND model_id='${expected}' AND usage IS NOT NULL`).n, helpers.length);
  }
});

test("8K reasoning checkpoints retry a truncated batch without losing the source or advancing the cursor", { timeout: 35000 }, async t => {
  const { helpers, main, send, query } = await setup(t, 10, (text, i, cap) =>
    i === 2 || cap < 1800 ? { ...answer("BAD-PARTIAL"), finishReason: "length" } : keep(text),
    { route: "deepseek-flash", output: i => "Record-" + i + " " + "x".repeat(7800) });
  const result = await send();
  assert.equal(result.fallbackFrom, undefined);
  assert.ok(helpers.length >= 3);
  assert.ok(helpers[2].text.length < helpers[1].text.length);
  assert.doesNotMatch(helpers[2].text, /START-SRC|BAD-PARTIAL/);
  assert.match(helpers[2].text, /Project code Q89/);
  for (const { text, cap } of helpers) assert.ok(Math.ceil(Buffer.byteLength(text) / 3) + cap <= 8192);
  assert.match(main.at(-1).text, /Q89/);
  const completed = [...helpers.filter((_, i) => i !== 1), ...main].map(h => h.text).join("\n");
  assert.doesNotMatch(completed, /BAD-PARTIAL/);
  for (let i = 0; i < 10; i++) assert.ok(completed.includes("Record-" + i + " "));
  assert.equal(query("SELECT count(*) AS n FROM agent_model_calls WHERE purpose='context_compaction' AND usage IS NOT NULL").n, helpers.length);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 0);
});

test("persistent 8K truncation spends at most one retry and never publishes partial text", { timeout: 35000 }, async t => {
  const { helpers, main, send, query } = await setup(t, 10, () =>
    ({ ...answer("BAD-PARTIAL"), finishReason: "length" }), { route: "deepseek-flash" });
  assert.equal((await send()).fallbackFrom?.id, "agent-core-full-compact");
  assert.equal(helpers.length, 2);
  assert.match(helpers[1].text, /START-SRC/);
  assert.doesNotMatch(helpers[1].text + main.at(-1).text, /BAD-PARTIAL/);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 0);
});

test("a truncated 8K checkpoint cannot spend the main reply's reserved call on a retry", { timeout: 35000 }, async t => {
  const { helpers, main, send, query } = await setup(t, 10, () =>
    ({ ...answer("BAD-PARTIAL"), finishReason: "length" }), { route: "deepseek-flash", cap: 2 });
  assert.equal((await send()).fallbackFrom?.id, "agent-core-full-compact");
  assert.equal(helpers.length, 1);
  assert.equal(main.length, 1);
  assert.doesNotMatch(main[0].text, /BAD-PARTIAL/);
  assert.equal(query("SELECT count(*) AS n FROM agent_model_calls WHERE purpose='context_compaction' AND denied=1").n, 1);
});

test("a truncated second batch cannot publish a digest and restarts resume the complete prefix", { timeout: 35000 }, async t => {
  const { stack, helpers, main, send, query } = await setup(t, 10, (text, i) =>
    i === 2 ? { ...answer("BAD-PARTIAL"), finishReason: "length" } : keep(text));
  const failed = await send();
  assert.equal(failed.fallbackFrom?.id, "agent-core-full-compact");
  assert.ok(failed.fragments.every(f => f.kind === "source"));
  assert.equal(helpers.length, 2);
  assert.match(helpers[0].text, /START-SRC/);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 1);
  const resumed = await send((await stack.boot({ replaceWorker: true })).client);
  assert.equal(resumed.fallbackFrom, undefined);
  assert.doesNotMatch(helpers[2].text, /START-SRC|BAD-PARTIAL/);
  assert.match(helpers[2].text, /Project code Q89/);
  assert.match(main.at(-1).text, /Q89/);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 0);
});

test("an edited prefix invalidates saved batch progress", { timeout: 35000 }, async t => {
  const { database, helpers, send, query } = await setup(t, 10, (text, i) =>
    i === 2 ? { ...answer("BAD-PARTIAL"), finishReason: "length" } : keep(text));
  assert.ok((await send()).fallbackFrom);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 1);
  const db = new Sqlite(database);
  try {
    assert.equal(db.prepare("UPDATE messages SET text = 'REVISED-SRC project code V44' WHERE text = 'START-SRC, project code Q89'").run().changes, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM chat_fts WHERE chat_fts MATCH 'V44'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM chat_fts WHERE chat_fts MATCH 'Q89'").get().n, 0);
  } finally { db.close(); }
  assert.equal((await send()).fallbackFrom, undefined);
  assert.match(helpers[2].text, /REVISED-SRC/);
  assert.doesNotMatch(helpers[2].text, /Q89|BAD-PARTIAL/);
});

const distinct = i => "Unique record " + i + " " + String.fromCharCode(65 + i % 26).repeat(8000);

test("a long private history reaches the first reply in one attempt with a metered checkpoint", { timeout: 35000 }, async t => {
  const { helpers, send, main, query } = await setup(t, 42, keep, { output: distinct });
  const result = await send();
  assert.equal(result.fallbackFrom, undefined);
  assert.ok(helpers.length > 12 && helpers.length <= 32);
  assert.equal(main.length, 1);
  assert.match(main[0].text, /Q89/);
  const all = helpers.map(h => h.text).join("\n") + main[0].text;
  for (let i = 0; i < 42; i++) assert.ok(all.includes("Unique record " + i + " "));
  assert.equal(query("SELECT count(*) AS n FROM agent_model_calls WHERE purpose='context_compaction' AND denied=0 AND usage IS NOT NULL").n, helpers.length);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 0);
});

test("an explicit attempt budget leaves one call for the main reply and resumes on the next turn", { timeout: 35000 }, async t => {
  // Leave room for the most recent exchange alongside a digest even as the
  // fixed prompt changes. The 41 older records still require over 12 calls.
  const { helpers, send, main, query } = await setup(t, 42, keep, {
    output: i => i === 41 ? "Latest exchange" : distinct(i), cap: 13,
  });
  assert.ok((await send()).fallbackFrom);
  assert.equal(helpers.length, 12);
  assert.equal(main.length, 1);
  assert.match(main[0].text, /Latest exchange/);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 1);
  assert.equal((await send()).fallbackFrom, undefined);
  assert.match(main.at(-1).text, /Q89/);
  assert.ok(helpers.length > 12 && helpers.length < 24);
  assert.equal(helpers.filter(h => h.text.includes("START-SRC")).length, 1);
});

test("8K sandbox schemas leave room for the latest exchange and resumable history", { timeout: 45000 }, async t => {
  const { helpers, send, main } = await setup(t, 42, keep, {
    output: i => i === 41 ? "Latest exchange" : distinct(i), cap: 13, sandbox: true,
  });
  assert.ok((await send()).fallbackFrom);
  assert.equal(helpers.length, 12);
  assert.equal(main.length, 1);
  assert.match(main[0].text, /sandbox_python/);
  assert.match(main[0].text, /Latest exchange/);
  assert.equal((await send()).fallbackFrom, undefined);
  assert.match(main.at(-1).text, /Q89/);
});

test("a private checkpoint still saves progress at its own safety limit", { timeout: 35000 }, async t => {
  const { helpers, send, main } = await setup(t, 72, keep, { output: distinct });
  assert.ok((await send()).fallbackFrom);
  assert.equal(helpers.length, 32);
  assert.equal((await send()).fallbackFrom, undefined);
  assert.match(main.at(-1).text, /Q89/);
  assert.equal(helpers.filter(h => h.text.includes("START-SRC")).length, 1);
});

test("switching private models after rollover reuses the authorized checkpoint", { timeout: 35000 }, async t => {
  const { stack, helpers, main, send, bot } = await setup(t, 1025, keep, { route: "wide" });
  const first = await send();
  await stack.client.updateBot(bot.id, { modelId: "wide-2" });
  const switched = await send();
  assert.equal(main.at(-1).model, "wide-2");
  assert.match(main.at(-1).text, /Q89/);
  assert.equal(helpers.length, 1);
  assert.deepEqual(switched.fragments[0], first.fragments[0]);
});

test("a dedicated summary route uses its own window and usage while the main route stays small", { timeout: 35000 }, async t => {
  const { main, helpers, query, send } = await setup(t, 42, keep, { dedicated: "wide" });
  const result = await send();
  assert.equal(result.fallbackFrom, undefined);
  assert.deepEqual(helpers.map(c => c.model), ["wide"]);
  assert.match(main[0].text, /Q89/);
  assert.equal(main[0].model, "small");
  assert.equal(query("SELECT model_id AS id FROM agent_model_calls WHERE purpose='context_compaction'").id, "wide");
});

test("a digest larger than the storage contract is never silently sliced", { timeout: 35000 }, async t => {
  const { send, main } = await setup(t, 10, () => answer("BAD-SLICE" + "x".repeat(4100)));
  const result = await send();
  assert.ok(result.fallbackFrom);
  assert.doesNotMatch(main[0].text, /BAD-SLICE/);
});

test("an absent summary model keeps both usage and calls on the primary route", { timeout: 35000 }, async t => {
  const { main, helpers, query, send } = await setup(t, 10, keep, { dedicated: "missing" });
  assert.equal((await send()).fallbackFrom, undefined);
  assert.ok(helpers.length > 1);
  assert.ok([...helpers, ...main].every(call => call.model === "small"));
  assert.equal(query("SELECT count(*) AS n FROM agent_model_calls WHERE model_id = 'missing'").n, 0);
});

test("expired progress cannot be replayed even with the same model and sources", { timeout: 35000 }, async t => {
  const { database, helpers, send } = await setup(t, 10, (text, i) =>
    i === 2 ? { ...answer("BAD-PARTIAL"), finishReason: "length" } : keep(text));
  assert.ok((await send()).fallbackFrom);
  const db = new DatabaseSync(database);
  try {
    assert.equal(db.prepare("UPDATE history_progress SET expires_at = 0").run().changes, 1);
  } finally { db.close(); }
  assert.equal((await send()).fallbackFrom, undefined);
  assert.match(helpers[2].text, /START-SRC/);
});

test("an interrupted rollover keeps the first source when the next turn moves the history window", { timeout: 35000 }, async t => {
  const { helpers, main, send, query } = await setup(t, 1025, (text, i) =>
    i === 2 ? { ...answer("BAD-PARTIAL"), finishReason: "length" } : keep(text));
  assert.ok((await send()).fallbackFrom);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 1);
  const resumed = await send();
  assert.equal(resumed.fallbackFrom, undefined);
  assert.ok(helpers[2].text.includes("Project code Q89"), "Checkpoint missing after window advanced");
  assert.ok(main.at(-1).text.includes("Q89"), "Original reference missing from model input");
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 0);
});

test("Chinese history reserves space for the complete digest and sizes each helper request", { timeout: 35000 }, async t => {
  const digest = "上海项目生产环境的发布编号为 Q89。" + "进度记录。".repeat(45);
  const { main, helpers, send } = await setup(t, 12, text => answer(text.includes("Q89") ? digest : "Missing"),
    { output: () => "巡检完成。".repeat(400) });
  const result = await send();
  assert.ok(helpers.every(({ text, cap }) => Math.ceil(Buffer.byteLength(text) / 3) + cap <= 8192),
    "Multibyte request exceeds the local window");
  assert.equal(result.fallbackFrom, undefined);
  assert.equal(result.fragments[0].text, digest);
  assert.ok(main.at(-1).text.includes("Q89"));
  assert.ok(result.estimatedTokens <= result.tokenBudget);
});

test("checkpoint history covers every source when a retry crosses the Worker message limit", async t => {
  const { RollingSummary } = await import("../../packages/core/dist/index.js");
  const history = Array.from({ length: 1031 }, (_, i) =>
    ({ kind: "turn", id: String(i), value: { input: "review", output: "x".repeat(100) } }));
  const requests = [];
  const policy = new RollingSummary(({ previous, sources }) => {
    requests.push(sources.length);
    return previous?.text ?? "First ID " + sources[0].id;
  }, "checkpoint", "1", 12288, 2, 1024, 200, {});
  const fragments = await policy.compact(history, 12288, t.signal);
  assert.equal(fragments[0].text, "First ID 0");
  assert.ok(requests.every(n => n <= 1024));
  assert.deepEqual(fragments.flatMap(f => f.sourceIds ?? [f.sourceId]), history.map(s => s.id));
});

test("scratch access is scoped to the current lease and private conversation", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Analyst", "Keep project references.");
  const first = store.createConversation(bot.id, localAdmin.userId);
  const second = store.createConversation(bot.id, localAdmin.userId);
  const next = room => {
    store.enqueue(bot.id, room.id, "Continue reading.", randomUUID(), localAdmin);
    return store.claim();
  };
  const key = "history-progress-v3";
  const get = { operation: "get", key };
  const data = { encoding: "text", data: "FIRST-ONLY" };
  const put = { operation: "put", key, data };
  const op = (claim, body) => store.helperBudgetOperation({ claim }, body);
  const left = next(first), right = next(second);
  assert.equal(op(left, put), true);
  const grant = { claim: left, purpose: "memory_consolidation" };
  assert.equal(store.helperBudgetOperation(grant, get), undefined);
  assert.equal(store.helperBudgetOperation(grant, put), undefined);
  assert.deepEqual(op(left, get), data);
  assert.equal(op(left, { ...get, key: "foreign" }), undefined);
  assert.equal(op(left, { ...put, data: { ...data, data: "x".repeat(32001) } }), false);
  assert.equal(op(right, get), null);
  assert.equal(op({ ...left, leaseId: right.leaseId }, get), undefined);
  store.finish(left.id, "succeeded", "Ready", null);
  store.releaseRunLease(left);
  assert.equal(op(left, get), undefined);
  assert.equal(op(left, put), undefined);
  assert.deepEqual(op(next(first), get), data);
});

test("a single-call attempt spends its only admission on the main reply", { timeout: 35000 }, async t => {
  const { helpers, main, send, query } = await setup(t, 10, keep, { cap: 1 });
  assert.ok((await send()).fallbackFrom);
  assert.equal(helpers.length, 0);
  assert.equal(main.length, 1);
  assert.equal(query("SELECT count(*) AS n FROM agent_model_calls WHERE denied=0").n, 1);
  assert.equal(query("SELECT count(*) AS n FROM history_progress").n, 0);
});
