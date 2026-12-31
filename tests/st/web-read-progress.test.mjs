import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { agentServices } from "../../packages/core/dist/index.js";
import { trustedHostExecutionPlugin } from "../../packages/execution/dist/index.js";
import { createApi } from "../../packages/http/dist/index.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { webSearchService, webSearchToolPlugin } from "../../packages/web-search/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { spawnWorker } from "../support/process.mjs";

test("the model receives a progress warning after unavailable or duplicate webpage reads", { timeout: 55_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-web-progress-"));
  const database = join(directory, "state.sqlite");
  const store = new Store(database);
  const app = store.access.createApplication("Host", ["bots", "host-executions"]);
  const owner = store.access.createServicePrincipal("Host user", localOwnerId);
  const token = store.access.issueCredential(app.id, owner.id).token;
  const bot = store.createBot("Reader", "Check public sources.", owner.id, null, ["fetch_webpage", "web_search"]);
  store.close();

  const inputs = [];
  let queries;
  const searches = [];
  const paths = ["blocked-a", "blocked-b", "body", "body", "body", "past-budget"];
  const model = await startFakeModel(t, (body, response) => {
    inputs.push(body.messages);
    const step = body.messages.filter(message => message.role === "tool").length;
    if (queries) {
      const stalled = body.messages.some(entry => entry.role === "user" && /Hyperbot read progress:|Research checkpoint/.test(entry.content));
      const query = queries[step];
      const batch = Array.isArray(query);
      const params = batch ? { urls: query.map(path => `https://example.net/${path}`) }
        : query?.url ? query : { queries: [query] };
      const message = query && !stalled ? { role: "assistant", content: null, tool_calls: [{
        id: `search-${step}`, type: "function", function: { name: batch || query.url ? "fetch_webpage" : "web_search",
          arguments: JSON.stringify(params) },
      }] } : { role: "assistant", content: stalled ? "Stop repeated lookups." : "No notice." };
      modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
      return;
    }
    const message = paths[step] ? { role: "assistant", content: null, tool_calls: [{
      id: `read-${step}`, type: "function", function: { name: "fetch_webpage",
        arguments: JSON.stringify({ url: `https://example.net/${paths[step]}` }) },
    }] } : { role: "assistant", content: "Research finished." };
    modelReply(response, body, message, { id: `progress-${inputs.length}`, model: "fixture" });
  });
  const gatewayUrl = model.origin + "/gateway/";
  const workerToken = randomUUID();
  const worker = await spawnWorker(t, workerToken, { name: "fixture", url: gatewayUrl });

  const provider = {
    id: "fixture-search", version: "1", provides: [webSearchService],
    activate(host) {
      host.provide(webSearchService, { id: "fixture", async search(query) {
        searches.push(query);
        if (query === "unavailable") return { status: "unavailable", sources: [] };
        if (query === "empty") return { status: "ok", sources: [] };
        return { status: "ok", sources: [{ title: "Report", url: "https://example.net/report",
          snippet: query.startsWith("lead") ? query : query === "updated" ? "Revised" : "Original", date: "" }] };
      } });
    },
  };
  const pagePlugin = webSearchToolPlugin({ nativeReader: true, fetchedPages: 3 });
  let attempts = 0;
  const reader = { async readWebpage(url) {
    if (new URL(url).pathname === "/large") {
      return { status: "ok", url, title: "", text: "x".repeat(11000) + new URL(url).search, truncated: false };
    }
    if (new URL(url).pathname === "/recover") {
      if (++attempts === 1) return { status: "unavailable", url, reason: "timeout", title: "", text: "", truncated: false };
      return { status: "ok", url, title: "", text: "Recovered evidence.", truncated: false };
    }
    if (new URL(url).pathname === "/records") {
      const row = url.endsWith("draft") ? { id: 7, state: "draft" }
        : url.endsWith("reordered") ? { state: "approved", id: 7 } : { id: 7, state: "approved" };
      return { status: "ok", url, title: "", text: JSON.stringify({ results: [row] }), truncated: false };
    }
    return url.endsWith("/body")
      ? { status: "ok", url, title: "Known evidence", text: "One distinct result.", truncated: false }
      : { status: "unavailable", url, reason: "http_status", httpStatus: 403, title: "", text: "", truncated: false };
  } };
  const webTools = { ...pagePlugin, activate(host) {
    return pagePlugin.activate({ ...host, get: service => service.id === agentServices.runtime.id ? reader : host.get(service) });
  } };
  const catalog = { id: "host-tools", version: "1" };
  const profile = trustedHostExecutionPlugin([{
    id: "host", version: "1", appId: app.id, userId: owner.id, botId: bot.id,
    submittedToolCatalogs: [catalog],
    modelRoutes: [{ id: "fixture", version: "1", mode: "execution", baseUrl: gatewayUrl, apiKey: "fixture" }],
  }]);
  const runtime = await activateHyperbotProfile({ database, profile: "minimal",
    worker: { url: worker.address, token: workerToken }, plugins: [profile, provider, webTools] });
  const api = createApi({ ...runtime.execution, modelCatalog: runtime.modelCatalog,
    token: randomUUID(), closeStoreOnClose: false, logger: false });
  api.addHook("onClose", () => runtime.host.close());
  t.after(async () => { await api.close(); await rm(directory, { recursive: true, force: true }); });
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const execution = await client.submitHostExecution({ version: 1, externalId: "read-progress", input: "Check public sources.",
    modelRoute: "fixture", model: { id: "fixture", acceptsImages: false }, toolCatalog: catalog, tools: [],
    context: { revision: "fixture-v1", history: [] } });
  // Native webpage tool is granted on the Bot. The run exercises the actual host confirmation loop.
  const result = await client.waitForRun(execution.run.id, undefined, AbortSignal.timeout(25_000));
  assert.equal(result.output, "Research finished.", worker.diagnostics());
  assert.equal(inputs.length, 7);
  const lastContent = index => inputs[index].findLast(message => message.role === "tool").content;
  const lastReceipt = index => JSON.parse(lastContent(index));
  const receipts = inputs.slice(1).map((_, index) => lastReceipt(index + 1));
  assert.deepEqual(receipts.map(receipt => receipt.status), [
    "unavailable", "unavailable", "ok", "ok", "ok", "retrieval_budget_exhausted",
  ]);
  assert.deepEqual(receipts.slice(0, 2).map(receipt => receipt.remainingPages), [2, 1]);
  assert.deepEqual(receipts.slice(2, 5).map(receipt => receipt.evidence.new), [1, 0, 0]);
  const warnings = inputs.map(messages => messages.filter(message => message.role === "user"
    && typeof message.content === "string" && message.content.includes("Hyperbot read progress:")).length);
  t.diagnostic(`model warnings per turn: ${JSON.stringify(warnings)}`);
  assert.deepEqual(warnings, [0, 0, 1, 1, 1, 2, 2]);
  assert.match(receipts[0].hyperbot_read_receipt, /read failed/);
  assert.match(receipts[5].hyperbot_read_receipt, /empty result/);

  async function checkSearch(sequence, parse = lastReceipt, inlineLimit = 8192) {
    queries = sequence;
    inputs.length = 0;
    const submission = await client.submitHostExecution({ version: 1, externalId: randomUUID(), input: "Find the report.",
      modelRoute: "fixture", model: { id: "fixture", acceptsImages: false }, toolCatalog: catalog, tools: [],
      toolResultLimits: { inlineLimit },
      context: { revision: "fixture-v1", history: [] } });
    const final = await client.waitForRun(submission.run.id, undefined, AbortSignal.timeout(20_000));
    assert.equal(final.output, "Stop repeated lookups.", worker.diagnostics());
    return inputs.slice(1).map((_, index) => parse(index + 1));
  }
  const repeats = await checkSearch(["report", "Report", "report", "unnecessary"]);
  assert.deepEqual(searches, ["report"]);
  assert.deepEqual(repeats.map(r => r.research.reusedQueries), [0, 1, 1]);
  assert.deepEqual(repeats.map(r => r.untrustedSources[0].snippet), ["Original", "Original", "Original"]);
  const changed = await checkSearch(["report", "Report", "updated", "empty", "unavailable"]);
  assert.deepEqual(searches, ["report", "report", "updated", "empty", "unavailable"]);
  assert.equal(changed[2].untrustedSources[0].snippet, "Revised");
  assert.match(changed[3].hyperbot_read_receipt, /empty result/);
  assert.match(changed[4].hyperbot_read_receipt, /read failed/);

  const batches = await checkSearch([
    ["blocked-a", "blocked-b"], ["body", "blocked-a"],
    ["body", "blocked-b"], ["body", "blocked-b", "beyond-limit"], ["unnecessary"],
  ], lastContent);
  assert.equal(batches.length, 4, "one fresh page resets the first stall, then two stale batches trigger the notice");
  const ids = new Set();
  assert.ok(JSON.parse(batches[0]).noNewEvidence);
  const summaries = batches.map((text, index) => {
    if (!index) return JSON.parse(text).pages;
    const [header, json] = text.split("\n");
    assert.match(header, /^Artifact ID: [a-f0-9-]{36}$/);
    ids.add(header);
    assert.equal(text, header + "\n" + json);
    return JSON.parse(json).pages;
  });
  assert.equal(ids.size, 3);
  assert.deepEqual(summaries.map(pages => pages[0].evidence?.new), [undefined, 1, 0, 0]);
  assert.deepEqual(summaries.at(-1).map(page => page.status), ["ok", "unavailable", "retrieval_budget_exhausted"]);

  const revisions = await checkSearch([
    ["records?v=draft"], ["records?v=draft"], ["records?v=published"],
    ["records?v=reordered"], ["records?v=published"], ["unnecessary"],
  ], lastContent);
  assert.deepEqual(revisions.map(value => JSON.parse(value.split("\n")[1]).pages[0].evidence.new),
    [1, 0, 1, 0, 0], "a changed record resets the stall, a different key order does not");

  const recovered = await checkSearch([["recover"], ["recover"], ["recover"], ["recover"], ["unnecessary"]], lastContent);
  const pages = recovered.map(value => JSON.parse(value.split("\n").at(-1)).pages[0]);
  assert.deepEqual(pages.map(page => page.status), ["unavailable", "ok", "ok", "ok"]);
  assert.deepEqual(pages.map(page => page.evidence?.new), [undefined, 1, 0, 0]);
  assert.equal(pages[0].retryable, true);
  assert.deepEqual(pages.map(page => !!page.retried), [false, true, false, false]);
  assert.equal(attempts, 2);

  const mixed = await checkSearch(Array.from({ length: 13 }, (_, i) =>
    i % 4 === 3 ? { url: "https://example.net/large?v=" + i } : "lead " + i));
  assert.equal(mixed.length, 12);
  assert.match(inputs.at(-1).at(-1).content, /Research checkpoint/);

  const first = { url: "https://example.net/large?v=1" };
  const second = { url: "https://example.net/large?v=2" };
  const third = { url: "https://example.net/large?v=3" };
  const sustained = await checkSearch([first, second, third, "lead A", first, "lead B", second, "lead C",
    third, "lead D", first, "lead E"], lastReceipt, 48_000);
  assert.equal(sustained[0].status, "ok");
  assert.equal(sustained[10].status, "partial");
  assert.equal(sustained[10].noNewEvidence, true);
  assert.match(sustained[10].next, /read_tool_result/);
  const paged = await checkSearch([first, first, second, second, second]);
  assert.equal(paged.length, 5);
  assert.ok(paged.every(page => page.status === "partial" && page.next_offset > 0));
  assert.equal(new Set(paged.map(page => page.result_id)).size, 5);
  assert.deepEqual(paged.map(page => !!page.noNewEvidence), [false, true, false, true, true]);
  const long = "large?" + "q".repeat(1800);
  const batch = [long, long, long, long, long];
  const pagedBatches = await checkSearch([batch, batch, [...batch, "body"], batch, batch]);
  assert.equal(pagedBatches.length, 5, "a fresh page beyond the first slice resets the stall");
  assert.ok(pagedBatches.every(page => page.status === "partial" && page.text.startsWith("Artifact ID: ")));
  assert.deepEqual(pagedBatches.map(page => !!page.noNewEvidence), [false, true, false, true, true]);
});
