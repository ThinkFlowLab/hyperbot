import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { deepSeekSettings, forwardDeepSeek } from "../support/live-dependencies.mjs";
import { modelReply, serveFixture } from "../support/openai.mjs";
import { spawnApi, spawnWorker, testDirectory } from "../support/process.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("private prefix survives a real tool round, compaction and a short follow-up", { timeout: 280_000 }, async t => {
  const live = process.env.HYPERBOT_LIVE_HISTORY_PREFIX === "1";
  const cloud = live ? deepSeekSettings() : { model: "deepseek-flash" };
  const id = () => randomBytes(5).toString("hex");
  const marker = "PIN-" + id(), reference = "ref-" + id(), resultCode = "R-" + id();
  const offer = "Shall I repeat the project PIN " + marker + "?";
  const folder = await testDirectory(t, "hb-pressure-");
  const database = join(folder, "history.sqlite");
  const store = new Store(database);
  t.after(() => store.close());
  const bot = store.createBot("Analyst", "Keep the original project PIN exactly. Use only the requested tools.");
  const chat = store.createConversation(bot.id, localAdmin.userId);
  const seed = (room, text, reply) => {
    const { run } = store.enqueue(bot.id, room.id, text, randomUUID(), localAdmin);
    const lease = store.claim();
    assert.equal(lease.id, run.id);
    store.finish(run.id, "succeeded", reply, null);
    store.releaseRunLease(lease);
  };
  seed(store.createConversation(bot.id, localAdmin.userId), reference, "Lookup result " + resultCode);
  seed(chat, "Permanent project PIN for the final report is " + marker + ". Preserve this exact code.", "Recorded.");
  function pad(from, count) {
    for (let i = from; i < from + count; i++) {
      const text = Array.from({ length: 240 }, (_, k) => "Line " + i + "." + k + " remains unchanged.").join(" ");
      seed(chat, "Unrelated activity " + i, text.slice(0, 6200));
    }
  }
  pad(0, 11);
  let phase = 0, calls = 0;
  let previous, priorHistory, replySawPin = false, summaryAligned = false, toolReturned = false, longPrefix = false, digestVisible = false;
  const key = randomUUID();
  const url = await serveFixture(t, async (request, response) => {
    if (request.method !== "POST" || request.headers.authorization !== "Bearer " + key || ++calls > 12) {
      return response.writeHead(403).end();
    }
    const raw = Buffer.concat(await Array.fromAsync(request));
    const body = JSON.parse(raw);
    const messages = body.messages;
    const history = messages.find(m => m.content?.startsWith?.("Historical background only:"))?.content;
    const summary = messages.at(-1).content?.includes("Respond with TEXT ONLY");
    const returned = messages.some(m => m.role === "tool" && m.content?.includes(resultCode));
    const layout = JSON.stringify([messages[0], body.tools]);
    if (phase === 1 && history?.length > 65536 && history.includes(marker)) longPrefix = true;
    if (phase === 2 && returned && history?.includes(marker)) toolReturned = true;
    // Padding between requests can extend the digest input past the previous history.
    // Compare the shared portion without the closing JSON delimiters.
    if (phase === 3 && summary && previous === layout && history?.includes(marker) && priorHistory) {
      const common = Math.min(history.length, priorHistory.length) - 2;
      summaryAligned = common > 65536 && history.slice(0, common) === priorHistory.slice(0, common);
    }
    if (phase === 3 && !summary && history?.includes('"history_summaries"') && history.includes(marker)) digestVisible = true;
    if (phase === 4 && messages.some(m => m.role === "assistant" && m.content === offer)) replySawPin = true;
    if (!summary) {
      previous = layout;
      priorHistory = history;
    }
    if (live) return forwardDeepSeek(cloud, request, response, raw, body);
    const reply = phase === 2 && !returned
      ? { role: "assistant", content: null, tool_calls: [{ type: "function", id: "lookup", function: {
          name: "search_sessions", arguments: JSON.stringify({ query: reference }),
        } }] }
      : { role: "assistant", content: summary ? "<summary>Project PIN " + marker + "</summary>"
          : ["", "READY", resultCode, offer, marker][phase] };
    modelReply(response, body, reply, { model: cloud.model, id: randomUUID(),
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 } });
  });
  const extension = join(folder, "window.mjs");
  await writeFile(extension, `import { nativeWindowPlugin } from ${JSON.stringify(new URL("../../packages/agent-core/dist/index.js", import.meta.url).href)};
    export default { apiVersion: 1, id: "prefix-window", version: "1", plugins: [nativeWindowPlugin(49152)] };`);
  const tokens = { worker: randomUUID(), api: randomUUID() };
  const quiet = { includeDiagnostics: false };
  const worker = await spawnWorker(t, tokens.worker, { name: cloud.model, url: url + "/v1", key },
    { DEEPSEEK_API_KEY: "" }, undefined, quiet);
  const api = await spawnApi(t, worker, tokens, database, {
    HYPERBOT_PROFILE: await writeProfile(folder, [extension]), HYPERBOT_MODEL_KEY: "", DEEPSEEK_API_KEY: "",
    HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_COMPOSIO_API_KEY: "",
  }, quiet);
  const client = new HyperbotClient(api.address, tokens.api);
  async function check(input, expected) {
    phase++;
    if (live && phase > 1) await sleep(5000, undefined, { signal: t.signal });
    const run = await client.sendMessage(chat.id, input, randomUUID());
    const done = await client.waitForRun(run.id, undefined, t.signal);
    assert.equal(done.state, "succeeded", "Pressure replay failed at phase " + phase);
    assert.ok(done.output.trim() === expected, "Unexpected answer at phase " + phase);
  }
  await check("Reply only READY. Do not use any tools.", "READY");
  await check("Call search_sessions now with query " + reference + ". Reply only with the R- code in the lookup result.", resultCode);
  pad(11, 6);
  await check("Reply only with this question, replacing <code> with the complete original project PIN including PIN-: Shall I repeat the project PIN <code>?", offer);
  await check("Yes", marker);
  assert.ok(replySawPin, "Short acceptance must see the actual preceding offer");
  assert.deepEqual({ longPrefix, toolReturned, summaryAligned, digestVisible },
    { longPrefix: true, toolReturned: true, summaryAligned: true, digestVisible: true });
  const { cache } = await client.usage({ conversationId: chat.id });
  assert.equal(cache.measuredCalls, cache.calls);
  assert.ok(cache.changes.compactions > 0 && cache.calls >= 5);
  t.diagnostic(JSON.stringify({ live, phase, calls, cache }));
});
