import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";
import { writeProfile } from "../support/profiles.mjs";
import { decisionArchive } from "../support/rolling-archive.mjs";

test("HX-65 compacts each decision before the next phase at 16K", { timeout: 60_000 }, async t => {
  const root = await testDirectory(t, "hb-decisions-");
  const extension = join(root, "window.mjs");
  const core = new URL("../../packages/agent-core/dist/index.js", import.meta.url).href;
  await writeFile(extension, `import { nativeWindowPlugin } from ${JSON.stringify(core)};
    export default { apiVersion: 1, id: "archive-window", version: "1", plugins: [nativeWindowPlugin(16384)] };`);
  const database = join(root, "archive.sqlite");
  const name = "decision-fixture";
  let summaries = 0, throttled;
  const fixture = await startFakeModel(t, (body, response) => {
    const prompt = body.messages.map(m => m.content).join("\n");
    const helper = prompt.includes("Respond with TEXT ONLY");
    if (helper && ++summaries === 1) {
      throttled = prompt;
      response.writeHead(429, { "content-type": "application/json", "retry-after-ms": "10" });
      response.end(JSON.stringify({ error: { message: "Busy", type: "rate_limit_error" } }));
      return;
    }
    if (helper && summaries === 2) assert.equal(prompt, throttled);
    const facts = ["DEC-12", "DEC-29"].filter(id => prompt.includes(id)).join(" ");
    const content = helper ? `<summary>${facts}</summary>` : facts;
    modelReply(response, body, { role: "assistant", content }, {
      id: randomUUID(), model: name, usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
  });
  const { client } = await launchStack(t, {
    database, profile: await writeProfile(root, [extension]), model: { name, url: fixture.url },
  });
  const bot = await client.createBot("Analyst", "Keep all decision IDs.");
  const chat = await client.createConversation(bot.id);
  const origins = [];
  for (const id of ["DEC-12", "DEC-29"]) {
    const store = new Store(database);
    try {
      for (const [input, reply] of decisionArchive(id, "Recorded.")) {
        const { run } = store.enqueue(bot.id, chat.id, input, randomUUID(), localAdmin);
        const lease = store.claim();
        assert.equal(lease.id, run.id);
        store.finish(run.id, "succeeded", reply, null);
        store.releaseRunLease(lease);
        if (input === id) origins.push(run.id);
      }
    } finally { store.close(); }
    const before = summaries;
    const run = await client.sendMessage(chat.id, "List all decisions.", randomUUID());
    const result = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(result.state, "succeeded", result.error);
    assert(summaries > before, id + " must trigger compaction");
    assert.equal(result.output.trim(), origins.length === 1 ? "DEC-12" : "DEC-12 DEC-29");
    const { fragments, fallbackFrom } = await client.runContext(run.id);
    assert.equal(fallbackFrom, undefined);
    for (const origin of origins) assert(fragments.some(f => f.kind === "summary" && f.sourceIds.includes(origin)));
  }
});
