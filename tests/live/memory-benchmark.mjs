import { memoryStep } from "../support/memory-report.mjs";
import test from "node:test";
import { mode, sampling, rotate } from "../support/rotation.mjs";
import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { memoryState } from "../support/memory-state.mjs";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { spawnWorker } from "../support/process.mjs";
import { english, chinese, topics, corrections, unrelated, recallMiss } from "../support/memory-cases.mjs";
import { WorkerRuntime } from "../../packages/agent-core/dist/worker-runtime.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/memory-recall.js";
import { AgentCoreMemoryCapture } from "../../packages/agent-core/dist/memory-capture.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { eligibleStatements } from "../../packages/persistence/dist/memory-eligibility.js";
import { recallMemories } from "../../packages/memory/dist/index.js";

test("live synthetic Bot memory", { timeout: 600_000 }, async t => {
  const token = randomUUID();
  const { model, key, url } = deepSeekSettings();
  const worker = await spawnWorker(t, token, { name: model, key, url: url.href },
    {}, process.env.HYPERBOT_TEST_PYTHON, { includeDiagnostics: false });
  const runtime = new WorkerRuntime(new URL(worker.address), token);
  const capture = new AgentCoreMemoryCapture(runtime);
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Guide", "Assist.").id;
  const stats = {};
  const failures = [];
  const captured = new Set();
  const emptyBatches = [];
  const recallMisses = {};
  const step = (group, i, count, operation) => memoryStep(group, i + 1, count, operation,
    { stats, failures, emptyBatches, recallMisses });
  function check(name, i, ok) {
    const row = stats[name] ??= { passed: 0, total: 0 };
    row.total++;
    if (ok) row.passed++;
    else failures.push(name + "-" + (i + 1));
  }
  if (!sampling) memoryState(check);
  const deadline = () => AbortSignal.any([t.signal, AbortSignal.timeout(39000)]);
  for (const [name, inputs] of Object.entries({ english, chinese })) {
    for (let i = 0; i < inputs.length; i += 3) {
      const batch = inputs.slice(i, i + 3);
      const tags = new Map();
      const selected = await step(name, i, batch.length, () => capture.extract(eligibleStatements(batch.join("\n")).join("\n"), deadline(),
        undefined, undefined, (text, terms) => tags.set(text, terms)));
      if (!selected.length) emptyBatches.push(name + "-" + (i + 1));
      for (const [j, text] of batch.entries()) {
        check(name, i + j, selected.includes(text));
        if (selected.includes(text)) {
          store.addMemory(bot, text, { tags: tags.get(text) });
          captured.add(text);
        }
      }
    }
  }
  const subset = (list, count) => sampling ? rotate([...list.entries()], count, 2) : list.entries();
  const ranker = new AgentCoreMemoryRecall(runtime);
  for (const [i, [text, query]] of subset(topics, 10)) {
    const candidates = store.recallCandidates(bot, query, 100);
    const hits = await step("paraphrase", i, 1, () => recallMemories(ranker, query, candidates, deadline()));
    const reason = recallMiss(text, captured, candidates, hits);
    if (reason) recallMisses["paraphrase-" + (i + 1)] = reason;
    check("paraphrase", i, hits.has(text));
  }
  for (const [i, query] of subset(unrelated, 5)) {
    const hits = await step("unrelated", i, 1, () => recallMemories(ranker, query, store.recallCandidates(bot, query, 100), deadline()));
    check("unrelated", i, hits.size === 0);
  }
  for (const [i, [old, update]] of subset(corrections, 7)) {
    const existing = ["I like tea.", "我常去图书馆。"];
    const at = i % 3;
    existing.splice(at, 0, old);
    const result = await step("correction", i, 1, () => capture.review(update, existing, deadline()));
    check("correction", i, result.kind === "replace" && result.index === at);
  }
  const total = Object.values(stats).reduce((n, row) => n + row.total, 0);
  const expected = sampling ? 72 : 200;
  const report = { mode, model, complete: total === expected, total, passed: total - failures.length, stats, failures, emptyBatches, recallMisses };
  console.log(JSON.stringify(report));
  if (process.env.MEMORY_REPORT) await writeFile(process.env.MEMORY_REPORT, JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      "## Bot memory · " + report.passed + "/" + total, "", "| Group | Passed | Total |", "| --- | ---: | ---: |",
      ...Object.entries(stats).map(([name, row]) => ["", name, row.passed, row.total, ""].join("|")),
      "", "Synthetic failures · " + (failures.join(", ") || "none"), "",
    ].join("\n"));
  }
  if (process.env.JIUWEN_REPORT) {
    // Reuse the exact same captured notes and tags. No additional generation requests.
    const { compare } = await import("../../examples/jiuwen-memory/benchmark.mjs");
    await compare({ url: worker.address, token }, store.listMemories(bot, 100).reverse(), process.env.JIUWEN_REPORT);
  }
  assert.equal(total, expected);
  if (!sampling) for (const group of ["sessions", "longHistory", "privacy", "forget", "experience"]) {
    assert.equal(stats[group].passed, stats[group].total, group);
  }
  assert.equal(stats.english.total + stats.chinese.total, 50);
  assert.ok(stats.english.passed + stats.chinese.passed >= 48);
  assert.ok(stats.paraphrase.passed >= stats.paraphrase.total * 0.9);
  assert.equal(stats.correction.passed, stats.correction.total);
  assert.equal(stats.unrelated.passed, stats.unrelated.total);
});
