// Fixed bilingual retrieval diagnostic. Only GROUP_GENERATE_TAGS=1 uses a paid model.
import { spawnWorker } from "../../tests/support/process.mjs";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { safeMemoryReviewText } from "../../packages/persistence/dist/memory-eligibility.js";
import { languageProbes } from "./group-language.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { groupHits } from "../../packages/execution/dist/group-memory.js";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { recallMemories } from "../../packages/memory/dist/index.js";

const projects = ["Atlas", "Quartz", "Falcon", "Comet", "Orchid", "Nimbus", "鲸鱼", "红杉", "雨燕", "山茶", "青松", "白鹭"];
const sdk = fileURLToPath(new URL("./full.json", import.meta.url));

// Enrich the same saved notes once. Neither retrieval pipeline receives query labels.
async function enrich(t, key) {
  assert.ok(key && process.env.GROUP_LANGUAGE_PROBES, "Tag generation requires the language set and LLMBOTS_API_KEY");
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name: "deepseek-flash", key, url: "https://api-4-agent-ci-infra.llmbots.co/v1" });
  const runtime = new WorkerRuntime(new URL(worker.address), token);
  const tags = new Map();
  let errors = 0;
  for (const room of [0, 1]) {
    const texts = [];
    languageProbes((_, text) => { texts.push(text); return text; }, () => {}, "a", "b", room);
    for (let i = 0; i < texts.length; i += 4) {
      const statements = texts.slice(i, i + 4);
      try {
        await runtime.extractGroupMemory(statements, t.signal, undefined, undefined, (text, terms) => {
          const clean = [...new Set(terms.filter(safeMemoryReviewText))];
          if (clean.length) tags.set(text, clean);
        });
      } catch { errors++; }
    }
  }
  return { tags, errors };
}

async function replay(t, profile, hints) {
  const { host, execution } = await activateHyperbotProfile({ profile, database: ":memory:",
    worker: { url: "http://127.0.0.1:1", token: randomUUID() } });
  try {
    const { store, memories, retriever } = execution;
    const { userId } = localAdmin;
    const [writer, second, botId] = ["Lead", "Ops", "Reader"].map(name => store.createBot(name, "Assist").id);
    const rooms = ["North", "South"].map(name => store.groups.create(name, userId).id);
    const probes = [];
    const audience = new Map();
    for (const [j, groupId] of rooms.entries()) {
      for (const id of [writer, second, botId]) store.groups.addMember(groupId, "bot", id);
      const add = (author, text, tags = []) => {
        memories.addMemory(author, text, { visibility: "shared", tags: hints?.get(text) ?? tags },
          { kind: "manual", groupId, userId, runId: null, actionId: null });
        audience.set(text, groupId);
        return text;
      };
      const ask = (category, query, expected, alternates) => probes.push({ groupId, query, expected, category, alternates });
      if (process.env.GROUP_LANGUAGE_PROBES) {
        languageProbes(add, ask, writer, second, j);
        continue;
      }
      for (const [i, topic] of projects.entries()) {
        const cn = i >= 6;
        const id = 100 + j * 20 + i;
        const alias = "lane" + id;
        const release = add(writer, cn ? topic + "发布审批需要签字编号" + id : topic + " release signoff code " + id, [alias]);
        const audit = add(second, cn ? topic + "财务审计安排在第" + (id - 98) + "周" : topic + " audit in week " + (id - 98));
        ask("direct", topic + (cn ? "发布审批" : " release signoff"), [release]);
        ask("tag", alias, [release]);
        ask("twoPublishers", topic, [release, audit]);
      }
      // Bury all target records beyond the recent window of the first publisher.
      for (let i = 0; i < 140; i++) add(writer, "库存记录 inventory " + j + "-" + i);
      for (const query of ["cobalt", "月食", "松饼", "violin", "elephant", "咖啡"]) ask("unrelated", query, []);
      for (const query of ["Jasper release signoff", "Topaz audit", "海马发布审批", "天鹅财务审计"]) ask("unknownProject", query, []);
    }
    const stats = {};
    let leaks = 0, errors = 0;
    const method = retriever.groupReferences ? "groupReferences" : "rankGroup";
    const original = retriever[method]?.bind(retriever);
    const checked = original ? { ...retriever, async [method](args) {
      try { return await original(args); } catch (error) { errors++; throw error; }
    } } : retriever;
    // Finish cold sync outside the 3s peer search budget.
    if (retriever.groupReferences) await retriever.groupReferences({ groupId: rooms[0], query: "warmup", signal: t.signal });
    const useAlternates = process.env.GROUP_ALTERNATES === "1";
    const tool = new BotMemorySearch(store, memories, checked);
    const roomScopes = new Map();
    if (useAlternates) {
      for (const groupId of rooms) {
        const { dispatch } = store.postGroup(groupId, "probe", [botId], null, randomUUID(), localAdmin);
        store.claim();
        roomScopes.set(groupId, store.toolScope(dispatch.runs[0].id));
      }
    }
    for (const { groupId, query, expected, category, alternates } of probes) {
      let hits;
      if (useAlternates && alternates?.length) {
        const scope = roomScopes.get(groupId);
        const offer = tool.definitions(scope).find(d => d.definition.name === "search_bot_memory");
        const res = await tool.execute(offer, { query, alternates, limit: 5 }, { ...scope, signal: t.signal });
        hits = (res.memoryReferences ?? []).map(ref => ref.text);
      } else {
        const group = await groupHits(store, memories, checked, { userId, botId, groupId, runId: randomUUID() }, query, t.signal);
        hits = [...(await recallMemories(checked, query, [], t.signal, group)).keys()];
      }
      if (hits.some(text => audience.get(text) !== groupId)) leaks++;
      const bucket = stats[category] ??= { total: 0, passed: 0, top1: 0, returned: 0 };
      bucket.total++;
      bucket.returned += hits.length;
      if (expected.includes(hits[0])) bucket.top1++;
      if (expected.length ? expected.every(text => hits.includes(text)) : !hits.length) bucket.passed++;
    }
    return { stats, leaks, errors };
  } finally { await host.close(); }
}

test("scope before limit, sibling projects and independent publishers", async t => {
  const key = process.env.LLMBOTS_API_KEY;
  process.env.LLMBOTS_API_KEY = "fixture";
  const enriched = process.env.GROUP_GENERATE_TAGS === "1" ? await enrich(t, key) : undefined;
  process.env.HYPERBOT_PERSONAL_MEMORY = "native";
  process.env.HYPERBOT_GROUP_MEMORY = "jiuwen";
  delete process.env.HYPERBOT_JIUWEN_BGE_PATH;
  const results = { native: await replay(t, "application", enriched?.tags) };
  if (process.env.NATIVE_ONLY !== "1") results.jiuwen = await replay(t, sdk, enriched?.tags);
  if (enriched) for (const row of Object.values(results)) {
    row.taggedNotes = enriched.tags.size;
    row.tagBatchErrors = enriched.errors;
  }
  console.log(JSON.stringify(results));
  if (process.env.GROUP_STRESS_REPORT) await writeFile(process.env.GROUP_STRESS_REPORT, JSON.stringify(results, null, 2));
  for (const row of Object.values(results)) {
    assert.equal(row.leaks, 0);
    assert.equal(row.errors, 0);
  }
});
