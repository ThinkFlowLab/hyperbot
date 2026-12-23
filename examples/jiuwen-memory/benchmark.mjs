import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/index.js";
import { recallMemories, semanticHits } from "../../packages/memory/dist/index.js";
import { english, chinese, topics, unrelated } from "../../tests/support/memory-cases.mjs";
import { jiuwenOnly } from "./plugin.mjs";
import { spawnWorker } from "../../tests/support/process.mjs";

const profile = fileURLToPath(new URL("./profile.json", import.meta.url));
const direct = ["不吃香菜", "乘坐高铁", "无糖咖啡", "粤语交流", "常住地", "周六游泳", "电子版发票",
  "清晨写作", "手机阅读", "幻灯片风格", "摄氏度", "表格比较", "备份数据", "工作日", "安静的酒店",
  "简体中文", "开启字幕", "母语", "徒步旅行", "九月休假"];
const probes = [
  ...topics.map(([text, query], i) => [i < 15 ? "en" : "zh", query, text]),
  ...unrelated.map(query => ["unrelated", query, null]),
  ...direct.map((query, i) => ["directZh", query, chinese[i]]),
];

export async function compare(worker, notes, output) {
  const started = performance.now();
  const { host, execution } = await activateHyperbotProfile({ database: ":memory:", profile, worker });
  try {
    const startupMs = Math.round(performance.now() - started);
    const { store, memories, runtime, retriever } = execution;
    assert.equal(retriever.implementation.id, "jiuwen-memory-hybrid");
    const botId = store.createBot("Guide", "Assist.").id;
    for (const { text, tags } of notes) memories.addMemory(botId, text, { tags });
    const native = new AgentCoreMemoryRecall(runtime);
    const methods = ["native", "jiuwenOnly", "hybrid"];
    const results = Object.fromEntries(methods.map(name => [name, { groups: {}, times: [] }]));
    let errors = 0, completed = 0;
    const plugin = { ...retriever, async semanticCandidates(scope) {
      try {
        const hits = await retriever.semanticCandidates(scope);
        scope.signal.throwIfAborted();
        completed++;
        return hits;
      }
      catch (error) { errors++; throw error; }
    } };
    const providers = { native, jiuwenOnly: jiuwenOnly(plugin.semanticCandidates), hybrid: plugin };
    async function run(method, query) {
      const signal = AbortSignal.timeout(10000);
      const scope = { botId, runId: randomUUID(), userId: "owner", appId: null };
      const start = performance.now();
      const candidates = memories.recallCandidates(botId, query, 100);
      const semantic = await semanticHits(providers[method], memories, scope, query, undefined, signal);
      const ranked = await recallMemories(providers[method], query, candidates, signal, semantic);
      return { hits: [...ranked.keys()], ms: performance.now() - start };
    }
    const firstIndexMs = Math.round((await run("jiuwenOnly", "warmup")).ms);
    await run("native", "warmup");
    for (const [i, [group, query, target]] of probes.entries()) {
      // Rotate the order to share Worker warm-up and scheduling noise.
      for (let k = 0; k < methods.length; k++) {
        const method = methods[(i + k) % methods.length];
        const { hits, ms } = await run(method, query);
        const row = results[method];
        row.times.push(ms);
        const stats = row.groups[group] ??= { n: 0, top1: 0, passed: 0, returned: 0, misses: [] };
        stats.n++;
        stats.returned += hits.length;
        if (hits[0] === target) stats.top1++;
        if (target === null ? hits.length === 0 : hits.includes(target)) stats.passed++;
        else stats.misses.push(stats.n);
      }
    }
    for (const row of Object.values(results)) {
      row.times.sort((a,b) => a - b);
      const quantile = p => Number(row.times[Math.ceil(row.times.length * p) - 1].toFixed(2));
      row.p50Ms = quantile(0.5);
      row.p95Ms = quantile(0.95);
      delete row.times;
    }
    assert.equal(errors, 0, "JiuwenMemory lookup failed or timed out");
    assert.equal(completed, probes.length * 2 + 1, "Missing SDK responses");
    const report = { notes: notes.length, tagged: notes.filter(note => note.tags?.length).length,
      startupMs, firstIndexMs, completed, errors, results };
    if (output) await writeFile(output, JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
    return report;
  } finally { await host.close(); }
}

if (import.meta.main) test("compare retrieval on untagged synthetic notes", async t => {
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name: "no-generation", url: "http://127.0.0.1:1/v1" });
  await compare({ url: worker.address, token }, [...english, ...chinese].map(text => ({ text })), process.env.JIUWEN_REPORT);
});
