// Supplementary retrieval diagnostic. No external model requests or answer generation.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/index.js";
import { recallMemories, semanticHits } from "../../packages/memory/dist/index.js";
import { select } from "../../tests/support/long-memory.mjs";
import { spawnWorker } from "../../tests/support/process.mjs";

const profile = fileURLToPath(new URL("./full.json", import.meta.url));

function populate(store, q) {
  const botId = store.createBot("Guide", "Assist.").id;
  const sessions = new Map();
  for (const [j, turns] of q.haystack_sessions.entries()) {
    for (let i = 0; i < turns.length;) {
      const first = i;
      const user = turns[i]?.role === "user" ? turns[i++].content : "";
      const assistant = turns[i]?.role === "assistant" ? turns[i++].content : "";
      assert.ok(i > first);
      const text = [q.haystack_dates[j], user, assistant].join("\n").slice(0, 1000).toWellFormed();
      const note = store.addMemory(botId, text);
      sessions.set(note.id, j);
    }
  }
  return { botId, sessions, q };
}

test("LongMemEval_S turn previews as private notes", async t => {
  const raw = await readFile(process.argv[2] + "/s.json");
  assert.equal(createHash("sha256").update(raw).digest("hex"), "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442");
  const rows = select(JSON.parse(raw), false).filter(q => !q.question_id.endsWith("_abs"));
  assert.equal(rows.length, 72);
  process.env.LLMBOTS_API_KEY = "fixture";
  process.env.HYPERBOT_PERSONAL_MEMORY = "jiuwen";
  process.env.HYPERBOT_GROUP_MEMORY = "native";
  const bge = Boolean(process.env.HYPERBOT_JIUWEN_BGE_PATH);
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name: "no-generation", url: "http://127.0.0.1:1/v1" });
  const stats = { native: {}, jiuwen: {} };
  let notes = 0;
  for (let i = 0; i < rows.length; i += 4) {
    const { host, execution } = await activateHyperbotProfile({ database: ":memory:", profile, worker: { url: worker.address, token } });
    try {
      const { store, retriever, runtime } = execution;
      const providers = { native: new AgentCoreMemoryRecall(runtime), jiuwen: retriever };
      const cases = rows.slice(i, i + 4).map(q => populate(store, q));
      // Synchronize all SDK writes before measuring retrieval.
      await retriever.semanticCandidates({ botId: cases[0].botId, query: "warmup", signal: t.signal });
      for (const { botId, sessions, q } of cases) {
        notes += sessions.size;
        const candidates = store.recallCandidates(botId, q.question, 100);
        for (const [name, provider] of Object.entries(providers)) {
          const scope = { botId, runId: randomUUID(), userId: "owner", appId: null };
          let completed = false;
          const checked = name === "native" ? provider : { ...provider, async semanticCandidates(args) {
            const result = await provider.semanticCandidates(args);
            args.signal.throwIfAborted();
            completed = true;
            return result;
          } };
          const semantic = await semanticHits(checked, store, scope, q.question, undefined, t.signal);
          if (name === "jiuwen") assert.ok(completed, "Missing SDK result");
          const ranked = await recallMemories(checked, q.question, candidates, t.signal, semantic);
          // Labels enter only here, after retrieval.
          const evidence = new Set(q.answer_session_ids);
          assert.ok(evidence.size && [...evidence].every(id => q.haystack_session_ids.includes(id)));
          const hits = [...ranked.values()].map(id => q.haystack_session_ids[sessions.get(id)]);
          const summary = stats[name][q.question_type] ??= { total: 0, top1: 0, any5: 0, all5: 0 };
          summary.total++;
          if (evidence.has(hits[0])) summary.top1++;
          if (hits.some(id => evidence.has(id))) summary.any5++;
          if ([...evidence].every(id => hits.includes(id))) summary.all5++;
        }
      }
    } finally { await host.close(); }
    console.log("completed", i + 4);
    if (process.env.LONG_RECALL_REPORT) await writeFile(process.env.LONG_RECALL_REPORT, JSON.stringify({ notes, bge, stats }, null, 2));
  }
  console.log(JSON.stringify({ notes, bge, stats }));
});
