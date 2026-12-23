import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { recallMemories } from "../../packages/memory/dist/index.js";
import { groupHits } from "../../packages/execution/dist/group-memory.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/index.js";

const topics = ["蓝鲸", "星河", "云杉", "猎鹰", "雪豹", "木棉", "海豚", "红枫", "灯塔", "蜻蜓"];
const negatives = ["量子纠缠", "月球引力", "二叉树", "柠檬蛋糕", "温度换算"];
const nativeOnly = process.env.NATIVE_ONLY === "1";
const profile = nativeOnly ? "application" : fileURLToPath(new URL(process.env.JIUWEN_DURABLE ? "./full.json" : "./group.json", import.meta.url));

test("same Bot pair, different group decisions", async t => {
  const { host, execution } = await activateHyperbotProfile({ profile, database: ":memory:",
    worker: { url: "http://127.0.0.1:1", token: randomUUID() } });
  t.after(() => host.close());
  const { store, memories, runtime, retriever } = execution;
  const native = nativeOnly ? retriever : new AgentCoreMemoryRecall(runtime);
  const a = store.createBot("Planner", "Assist").id;
  const b = store.createBot("Reviewer", "Assist").id;
  const userId = localAdmin.userId;
  const probes = [];
  for (const [j, team] of ["East", "West"].entries()) {
    const groupId = store.groups.create(team, userId).id;
    for (const bot of [a, b]) store.groups.addMember(groupId, "bot", bot);
    const scope = { botId: b, groupId, userId, appId: null };
    for (const [i, topic] of topics.entries()) {
      const expected = team + " " + topic + "发布前需要" + (i + 2 + j * 10) + "人签字";
      memories.addMemory(a, expected, { visibility: "shared" },
        { kind: "manual", groupId, userId, runId: null, actionId: null });
      probes.push({ scope, query: topic + "发布签字", expected, team });
    }
    for (const query of negatives) probes.push({ scope, query, team });
  }
  const report = {};
  for (const [name, provider] of Object.entries(nativeOnly ? { native } : { native, jiuwenGroup: retriever })) {
    const row = { top1: 0, top5: 0, unrelatedWithHits: 0, wrongRoom: 0, returned: 0, errors: 0 };
    const method = provider.groupReferences ? "groupReferences" : "rankGroup";
    const ranker = provider[method]?.bind(provider);
    const checked = ranker ? Object.assign(Object.create(provider), { async [method](args) {
      try { return await ranker(args); } catch (error) { row.errors++; throw error; }
    } }) : provider;
    const times = [];
    for (const { scope, query, expected, team } of probes) {
      const start = performance.now();
      const own = memories.recallCandidates(b, query, 100, "shared", scope.groupId);
      const group = await groupHits(store, memories, checked, { ...scope, runId: randomUUID() }, query, t.signal);
      const hits = [...(await recallMemories(checked, query, own, t.signal, group)).keys()];
      times.push(performance.now() - start);
      if (expected && hits[0] === expected) row.top1++;
      if (expected && hits.includes(expected)) row.top5++;
      if (!expected && hits.length) row.unrelatedWithHits++;
      if (hits.some(text => !text.startsWith(team + " "))) row.wrongRoom++;
      row.returned += hits.length;
    }
    times.sort((a,b) => a - b);
    report[name] = { ...row, p50Ms: +times[14].toFixed(2), p95Ms: +times[28].toFixed(2) };
  }
  const output = { positives: 20, unrelated: 10, report };
  console.log(JSON.stringify(output));
  if (process.env.GROUP_REPORT) await writeFile(process.env.GROUP_REPORT, JSON.stringify(output, null, 2));
  for (const row of Object.values(report)) {
    assert.equal(row.errors, 0);
    assert.equal(row.wrongRoom, 0);
    assert.equal(row.top1, output.positives);
    assert.equal(row.unrelatedWithHits, 0);
  }
});
