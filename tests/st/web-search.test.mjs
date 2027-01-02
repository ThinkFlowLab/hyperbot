import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { agentServices, toolServices } from "../../packages/core/dist/index.js";
import { persistenceServices } from "../../packages/persistence/dist/ports.js";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { ToolRegistry } from "../../packages/execution/dist/tools.js";
import { deepSeekSearchPlugin, webSearchService, webSearchToolPlugin } from "../../packages/web-search/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { testDirectory, spawnApi, spawnWorker } from "../support/process.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("public downloads classify verified text without changing binary file bytes", async t => {
  let file;
  const host = await activatePlugins([{
    id: "download-fixture", version: "1", provides: [agentServices.runtime, webSearchService, persistenceServices.store],
    activate(host) {
      host.provide(agentServices.runtime, { async downloadPublicFile() { return { status: "ok", ...file }; } });
      host.provide(webSearchService, { id: "fixture", async search() { assert.fail(); } });
      host.provide(persistenceServices.store, { tools: { enabled: () => new Set(["web_search"]) } });
    },
  }, webSearchToolPlugin()]);
  t.after(() => host.close());
  const [{ value: provider }] = host.collect(toolServices.scoped);
  const context = { botId: randomUUID(), runId: randomUUID(), signal: AbortSignal.timeout(3_000) };
  const [tool] = provider.definitions(context);
  for (const [name, bytes, type] of [
    ["data.csv", Buffer.from("name,值\nA,0"), "text/plain"],
    ["data.jsonld", Buffer.from('{"name":"A"}'), "text/plain"],
    ["notes.md", Buffer.from("# Research"), "text/markdown"],
    ["data.csv", Buffer.from([0xff]), "application/octet-stream"],
    ["data.csv", Buffer.from("a\0b"), "application/octet-stream"],
    ["data.bin", Buffer.from("name,value"), "application/octet-stream"],
  ]) {
    file = { name, bytes };
    const { artifact } = await provider.execute(tool, { url: "https://example.org/" + name }, context);
    assert.deepEqual(artifact, { name, bytes, mediaType: type });
  }
});

test("native research reuses a run's evidence and gives search and reading separate limits", async t => {
  const firstUrl = "https://example.net/research";
  let queried = 0;
  let read = 0;
  const fixtures = {
    id: "research-fixtures", version: "1", provides: [agentServices.runtime, webSearchService],
    activate(host) {
      host.provide(agentServices.runtime, {
        async readWebpage(url) {
          read++;
          return { status: "ok", url, title: "Source", text: "Evidence", truncated: false };
        },
      });
      host.provide(webSearchService, {
        id: "fixture",
        async search() {
          queried++;
          return { status: "ok", sources: [{ url: firstUrl, title: "Source", snippet: "Excerpt", date: "" }] };
        },
      });
    },
  };
  const host = await activatePlugins([fixtures, webSearchToolPlugin({ nativeReader: true, searchQueries: 1, fetchedPages: 1 })]);
  t.after(() => host.close());
  const [{ value: provider }] = host.collect(toolServices.registered);
  const context = { runId: randomUUID(), signal: AbortSignal.timeout(3_000) };
  const execute = async (name, input, active = context) => JSON.parse((await provider.execute(name, input, active)).content);
  assert.equal(provider.privateAssignmentRead("web_search"),true);
  assert.equal(provider.privateAssignmentRead("fetch_webpage"),true);
  assert.equal(provider.privateAssignmentRead("download_public_file"),false);
  const first = await execute("web_search", { queries: ["Find the source"] });
  assert.equal(first.research.newSources, 1);
  const repeat = await execute("web_search", { queries: ["find  the source"] });
  assert.equal(repeat.research.reusedQueries, 1);
  assert.equal(repeat.research.newSources, 0);
  assert.equal((await execute("web_search", { queries: ["Another query"] })).status, "retrieval_budget_exhausted");
  assert.equal(queried, 1);
  assert.equal((await execute("fetch_webpage", { url: firstUrl })).untrustedPage.text, "Evidence");
  assert.equal((await execute("fetch_webpage", { url: firstUrl + "#section" })).reused, true);
  assert.equal((await execute("fetch_webpage", { url: "https://example.com" })).status, "retrieval_budget_exhausted");
  assert.equal(read, 1);
  await execute("web_search", { queries: ["Find the source"] }, { ...context, runId: randomUUID() });
  assert.equal(queried, 2);
});

test("GAIA accepts fresh queries and pages after the evidence cache fills", async t => {
  const fixtures = { id: "uncapped-research", version: "1", provides: [agentServices.runtime, webSearchService],
    activate(host) {
      host.provide(agentServices.runtime, { async readWebpage(url) {
        return { status: "ok", url, title: "Test", text: "Evidence", truncated: false };
      } });
      host.provide(webSearchService, { id: "fixture", async search(query) {
        return { status: "ok", sources: [{ url: "https://example.org/" + query, title: query, snippet: "Test" }] };
      } });
    },
  };
  const host = await activatePlugins([fixtures, webSearchToolPlugin({
    nativeReader: true, searchQueries: Infinity, fetchedPages: Infinity,
  })]);
  t.after(() => host.close());
  const [{ value: provider }] = host.collect(toolServices.registered);
  const scope = { runId: randomUUID(), signal: t.signal };
  for (let i = 0; i < 130; i++) {
    const search = JSON.parse((await provider.execute("web_search", { queries: [String(i)] }, scope)).content);
    assert.equal(search.status, "ok");
    assert.equal(search.research.remainingQueries, undefined);
    const page = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.org/" + i }, scope)).content);
    assert.equal(page.status, "ok");
    assert.equal(page.remainingPages, undefined);
  }
});

test("independent search queries share a bounded result without losing their lower-ranked evidence", async t => {
  const sources = {
    id: "batch-search", version: "1", provides: [webSearchService],
    activate(host) {
      host.provide(webSearchService, {
        id: "fixture",
        async search(query, limit) {
          return { status: "ok", sources: Array.from({ length: limit }, (_, rank) => ({
            title: query + rank, url: `https://example.com/${query}/${rank}`, snippet: "a".repeat(420), date: "",
          })) };
        },
      });
    },
  };
  const host = await activatePlugins([sources, webSearchToolPlugin()]);
  t.after(() => host.close());
  const [{ value: provider }] = host.collect(toolServices.registered);
  async function search(queries) {
    const reply = await provider.execute("web_search", { queries }, { runId: randomUUID(), signal: AbortSignal.timeout(3000) });
    return JSON.parse(reply.content).untrustedSources;
  }
  assert.equal((await search(["alpha"])).length, 5);
  const two = await search(["alpha", "beta"]);
  assert.equal(two.length, 10);
  assert.deepEqual(two.slice(-2).map(source => source.title), ["alpha4", "beta4"]);
  const four = await search(["alpha", "beta", "gamma", "delta"]);
  assert.deepEqual(four.slice(0, 4).map(source => source.title), ["alpha0", "beta0", "gamma0", "delta0"]);
  assert.equal(four.length, 20);
  assert(JSON.stringify(four).length <= 48_000);
});

test("partial searches retain healthy sources, evict failed queries and respect cancellation", async t => {
  const calls = [];
  const host = await activatePlugins([{
    id: "partial-search", version: "1", provides: [agentServices.runtime, webSearchService],
    activate(services) {
      services.provide(agentServices.runtime, { async readWebpage() { throw Error("not used"); } });
      services.provide(webSearchService, { id: "fixture", async search(query, _limit, signal) {
        calls.push(query);
        if (query === "offline" && calls.filter(q => q === query).length === 1) return { status: "unavailable", sources: [] };
        if (query === "broken") throw Error("private diagnostic");
        if (query === "auth") return { status: "missing_credentials", sources: [] };
        if (query === "empty") return { status: "ok", sources: [] };
        if (query === "wait") await new Promise((_, reject) => {
          signal.throwIfAborted();
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        await new Promise(resolve => setImmediate(resolve));
        signal.throwIfAborted();
        return { status: "ok", sources: [{ url: "https://example.org/" + query, title: query, snippet: "", date: "" }] };
      } });
    },
  }, webSearchToolPlugin({ nativeReader: true, searchQueries: 3 })]);
  t.after(() => host.close());
  const [{ value: tool }] = host.collect(toolServices.registered);
  const run = randomUUID();
  const search = async (queries, runId = run, signal = t.signal) =>
    JSON.parse((await tool.execute("web_search", { queries }, { runId, signal })).content);
  const partial = await search(["offline", "good", "offline", "broken"]);
  assert.equal(partial.status, "ok");
  assert.deepEqual(partial.unavailableQueries, [1, 3, 4]);
  assert.deepEqual(partial.untrustedSources.map(source => source.title), ["good"]);
  assert.doesNotMatch(JSON.stringify(partial), /private diagnostic/);
  assert.deepEqual(calls, ["offline", "good", "broken"]);
  const recovered = await search(["good", "offline"]);
  assert.equal(recovered.unavailableQueries, undefined);
  assert.deepEqual(recovered.untrustedSources.map(source => source.title), ["good", "offline"]);
  assert.deepEqual(calls, ["offline", "good", "broken", "offline"]);
  assert.equal((await search(["broken", "empty"], randomUUID())).status, "unavailable");
  assert.equal((await search(["empty"], randomUUID())).status, "empty");
  assert.equal((await search(["broken", "broken"], randomUUID())).status, "unavailable");
  assert.equal((await search(["good", "auth"], randomUUID())).status, "missing_credentials");
  const stop = new AbortController();
  const pending = search(["good", "wait"], randomUUID(), stop.signal);
  setImmediate(() => stop.abort(new Error("stop search")));
  await assert.rejects(pending, /stop search/);
});

test("native webpage reader refuses non-public URLs before extraction", { timeout: 15_000 }, async t => {
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name: "fixture", url: "https://example.com" });
  const reader = new WorkerRuntime(new URL(worker.address), token);
  const signal = AbortSignal.timeout(3_000);
  for (const url of ["http://127.0.0.1/", "http://localhost/", "https://user:pass@example.com/"]) {
    const result = await reader.readWebpage(url, signal);
    assert.equal(result.status, "unavailable");
    assert.equal(result.text, "");
    assert.deepEqual(await reader.downloadPublicFile(url, signal), { status: "unavailable" });
  }
});

test("DeepSeek search uses the configured endpoint and current credential", async (t) => {
  const sent = [];
  const upstream = await startFakeModel(t, (body, res, req) => {
    sent.push({ path: req.url, key: req.headers.authorization, body });
    if (body.query === "redirect") {
      res.writeHead(302, { location: "/unexpected" }).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ results: [{ title: "Official source", url: "https://example.org/reference",
      snippet: "Evidence", date: null, content: "Full article" }] }));
  });
  let key;
  const baseURL = upstream.origin + "/gateway/v1/";
  const host = await activatePlugins([deepSeekSearchPlugin({ apiKey: () => key, baseURL })]);
  t.after(() => host.close());
  const provider = host.require(webSearchService);
  const signal = AbortSignal.timeout(8_000);
  assert.equal(provider.available(), false);
  assert.deepEqual(await provider.search("程序文档", 5, signal), { status: "missing_credentials", sources: [] });
  assert.deepEqual(sent, []);

  key = "fixture-credential";
  assert.equal(provider.available(), true);
  assert.deepEqual(await provider.search("程序文档", 5, signal), {
    status: "ok", sources: [{ title: "Official source", url: "https://example.org/reference", snippet: "Evidence", date: "" }],
  });
  key = "rotated-fixture";
  await assert.rejects(provider.search("redirect", 2, signal));
  assert.deepEqual(sent, [
    { path: "/gateway/v1/tools/search", key: "Bearer fixture-credential", body: { query: "程序文档", count: 5, need_content: false } },
    { path: "/gateway/v1/tools/search", key: "Bearer rotated-fixture", body: { query: "redirect", count: 2, need_content: false } },
  ]);
  assert.throws(() => deepSeekSearchPlugin({ apiKey: () => key, baseURL: "http://public.example" }), /Search Base URL/);
});

test("a profile-provided search reaches PersistentAgent only for enabled Bots", { timeout: 35_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-search-");
  const extension = join(directory, "search.mjs");
  await writeFile(extension, `
import { webSearchService, webSearchToolPlugin } from ${JSON.stringify(new URL("../../packages/web-search/dist/index.js", import.meta.url).href)};
export default { apiVersion: 1, id: "test-web-search", version: "1", plugins: [{
  id: "test-search-provider", version: "1", provides: [webSearchService],
  activate(host) {
    host.provide(webSearchService, {
      id: "fixture",
      async search(query, limit, signal) {
        signal.throwIfAborted();
        if (query === "offline") return { status: "unavailable", sources: [] };
        if (query === "access") return { status: "unavailable", httpStatus: 402, sources: [] };
        if (query !== "TaskGroup" || limit !== 5) throw new Error("Unexpected search request");
        const source = { title: "Task groups", url: "https://example.org/task-groups", snippet: "Search result excerpt", date: "" };
        return { status: "ok", sources: [source, { ...source, url: source.url + "#examples" },
          { ...source, url: "javascript:alert(1)" }] };
      },
    });
  },
}, webSearchToolPlugin()] };
`);
  const profile = await writeProfile(directory, [extension], [], "personal");
  const exposed = [];
  const toolReplies = [];
  const model = await startFakeModel(t, (body, res) => {
    const toolNames = body.tools?.map(({ function: tool }) => tool.name) ?? [];
    const offered = toolNames.includes("web_search");
    // Conversation runs may defer downloads even with web search enabled.
    // Ask Core to load the schema and still require it on the next call.
    const discovery = "find-download";
    const results = body.messages.filter(({ role }) => role === "tool");
    if (offered && !toolNames.includes("download_public_file") && toolNames.includes("tool_search")
        && !results.some(m => m.tool_call_id === discovery)) {
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{
        id: discovery, type: "function", function: { name: "tool_search",
          arguments: JSON.stringify({ query: "select:download_public_file" }) },
      }] }, { id: randomUUID(), model: "search-fixture" });
    }
    assert.equal(toolNames.includes("download_public_file"), offered);
    const reply = results.findLast(m => m.tool_call_id !== discovery);
    exposed.push(offered);
    let message = { role: "assistant", content: "Search unavailable." };
    if (reply) {
      const parsed = JSON.parse(reply.content);
      toolReplies.push(parsed);
      message.content = parsed.untrustedSources[0]?.url ?? "No sources.";
    } else if (offered) {
      const queries = toolReplies.length >= 2 ? ["access"]
        : toolReplies.length ? ["TaskGroup", "TaskGroup", "offline"] : ["TaskGroup", "TaskGroup"];
      message = { role: "assistant", content: null, tool_calls: [{
        id: "search-task-groups", type: "function", function: { name: "web_search", arguments: JSON.stringify({ queries }) },
      }] };
    }
    modelReply(res, body, message, { id: randomUUID(), model: "search-fixture" });
  });
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name: "search-fixture", url: model.url });
  const serverToken = randomUUID();
  const server = await spawnApi(t, worker, { api: serverToken, worker: token }, join(directory, "state.sqlite"), { HYPERBOT_PROFILE: profile });
  const client = new HyperbotClient(server.address, serverToken);
  const bot = await client.createBot("Researcher", "Find a source.", { enabledTools: [] });
  const other = await client.createBot("Writer", "Write short replies.", { enabledTools: [] });
  async function run(botId) {
    const job = await client.createRun(botId, "Find the TaskGroup reference.", randomUUID());
    const result = await client.waitForRun(job.id, undefined, AbortSignal.timeout(9_000));
    assert.equal(result.state, "succeeded", result.error);
    return result.output;
  }
  assert.equal(await run(bot.id), "Search unavailable.");
  await client.setBotTool(bot.id, "web_search", true);
  assert.equal(await run(bot.id), "https://example.org/task-groups");
  assert.equal(await run(bot.id), "https://example.org/task-groups");
  assert.equal(await run(other.id), "Search unavailable.");
  assert.deepEqual(exposed, [false, true, true, true, true, false]);
  const expected = { status: "ok", untrustedSources: [
    { title: "Task groups", url: "https://example.org/task-groups", snippet: "Search result excerpt", date: "" },
  ] };
  assert.deepEqual(toolReplies, [expected, { ...expected, unavailableQueries: [3] }]);
  const chat = await client.createConversation(bot.id);
  const job = await client.sendMessage(chat.id, "Find the reference online", randomUUID());
  const completed = await client.waitForRun(job.id, undefined, AbortSignal.timeout(9_000));
  assert.equal(completed.state, "succeeded");
  assert.equal(completed.progressUpdates?.length, 1);
  assert.equal(completed.progressUpdates[0].kind, "blocker");
  assert.match(completed.progressUpdates[0].text, /HTTP 402/);
});

test("the published DSH tool merges native DeepSeek searches and renders results for the Bot", async t => {
  const { dshDeepSeekSearchPlugin } = await import("../../packages/web-search/dist/index.js");
  let key;
  const queries = [];
  const server = await startFakeModel(t, (body, res, req) => {
    assert.equal(req.url, "/anthropic/v1/messages");
    assert.equal(req.headers["x-api-key"], "native-fixture");
    assert.equal(body.tools[0].type, "web_search_20250305");
    const q = body.messages[0].content[0].text.split(" ").at(-1);
    queries.push(q);
    if (q === "offline") {
      res.writeHead(503);
      res.end(JSON.stringify({ error: "private diagnostic" }));
      return;
    }
    res.end(JSON.stringify({ content: [{ type: "web_search_tool_result",
      content: [{ type: "web_search_result", title: q, url: "https://example.org/" + q, snippet: "fixture" }] }] }));
  });
  const host = await activatePlugins([
    dshDeepSeekSearchPlugin({ apiKey: () => key, baseURL: server.origin + "/anthropic/v1/" }),
    webSearchToolPlugin({ dshOutput: true }),
  ]);
  t.after(() => host.close());
  const [{ value: tool }] = host.collect(toolServices.registered);
  assert.equal(tool.available("web_search"), false);
  key = "native-fixture";
  assert.equal(tool.available("web_search"), true);
  const scope = { runId: randomUUID(), signal: AbortSignal.timeout(3000) };
  const out = await tool.execute("web_search", { queries: ["alpha", "beta", "alpha"] }, scope);
  assert.deepEqual(queries.sort(), ["alpha", "beta"]);
  assert.match(out.content, /^External web content/);
  assert.doesNotMatch(out.content, /Cite the relevant URLs/);
  assert.match(out.content, /https:\/\/example\.org\/beta/);
  const partial = await tool.execute("web_search", { queries: ["alpha", "offline", "beta"] }, scope);
  assert.match(partial.content, /Unavailable query positions \(1-based\): 2\./);
  assert.match(partial.content, /External web content[\s\S]*example\.org\/alpha[\s\S]*example\.org\/beta/);
  assert.doesNotMatch(partial.content, /private diagnostic|native-fixture/);
});

test("batch webpage artifacts retain ordered extended evidence and respect the shared page budget", async t => {
  const calls = [];
  let active = 0, peak = 0;
  const host = await activatePlugins([{
    id: "batch-reader", version: "1", provides: [agentServices.runtime, webSearchService],
    activate(services) {
      services.provide(webSearchService, { id: "fixture", async search() { return { status: "ok", sources: [] }; } });
      services.provide(agentServices.runtime, { async readWebpage(url, _signal, extended) {
        calls.push(url);
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        if (url.endsWith("/missing")) throw Error("unavailable");
        return { status: "ok", url, title: "", text: extended ? "a".repeat(15000) + "tail" : "a".repeat(12000), truncated: !extended };
      } });
    },
  }, webSearchToolPlugin({ nativeReader: true, fetchedPages: 6 })]);
  t.after(() => host.close());
  const [{ value: tool }] = host.collect(toolServices.registered);
  const scope = { runId: randomUUID(), signal: AbortSignal.timeout(3_000) };
  const urls = ["one", "one#same", "two", "three", "four", "five", "missing", "over"].map(path => "https://example.net/" + path);
  await tool.execute("fetch_webpage", { url: urls[0] }, scope);
  const batch = await tool.execute("fetch_webpage", { urls }, scope);
  const rows = JSON.parse(batch.artifact.bytes.toString());
  assert.deepEqual(rows.map(row => row.requestedUrl), urls);
  assert(rows.slice(0, 6).every(row => row.untrustedPage.text.endsWith("tail") && !row.untrustedPage.truncated));
  assert.equal(rows[6].status, "unavailable");
  assert.equal(rows[7].status, "retrieval_budget_exhausted");
  assert(peak <= 4);
  assert.equal(calls.length, 7);
  assert.equal(JSON.parse(batch.content).remainingPages, 0);
  const preview = JSON.parse((await tool.execute("fetch_webpage", { url: urls[2] }, scope)).content);
  assert.equal(preview.untrustedPage.truncated, true);
  assert.equal(preview.evidence.new, 0, "a cached prefix cannot add to the full batch response");
  assert.equal(calls.length, 7);
});

test("a paged inline read distinguishes stored text from a clipped source before the first page ends", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const { toolReply } = await import("../../packages/execution/dist/tool-results.js");
  const url = "https://example.test/notice";
  const progress = new ResearchSessions().forRun("fixture");
  const attempts = [];
  const read = async (url, _signal, extended) => {
    attempts.push(extended);
    const text = url.endsWith("/short") ? "a".repeat(9000) : "a".repeat(13000) + "final correction";
    return { status: "ok", url, title: "", text: extended ? text : text.slice(0, 12000),
      truncated: !extended && text.length > 12000 };
  };
  const fetch = input => fetchPages(read, progress, 2, input, AbortSignal.timeout(1000));
  async function firstPage(url) {
    const { content } = await fetch({ url });
    const page = JSON.parse(toolReply({ id: randomUUID(), effect: "read", status: "complete", content }, true, { inlineLimit: 8192 }));
    assert.equal(page.status, "partial");
    assert(!content.includes("final correction"));
    return page;
  }
  assert(!(await firstPage(url + "/short")).text.includes('"next"'));
  const first = await firstPage(url);
  assert(first.text.includes("truncated") && first.text.includes("urls"));
  const repeated = await firstPage(url);
  assert(repeated.noNewEvidence && repeated.text.includes("urls"));
  assert.deepEqual(attempts, [false, false]);
  const batch = await fetch({ urls: [url + "#correction"] });
  assert.equal(JSON.parse(batch.content).remainingPages, 0);
  assert(JSON.parse(batch.artifact.bytes.toString())[0].untrustedPage.text.endsWith("final correction"));
  const cached = await firstPage(url);
  assert(cached.noNewEvidence && cached.text.includes("earlier") && !cached.text.includes("urls"));
  assert.equal(JSON.parse((await fetch({ url: url + "/extra" })).content).status, "retrieval_budget_exhausted");
  assert.deepEqual(attempts, [false, false, true]);
});

test("page recovery coalesces explicit retries and respects shared budgets and permanent failures", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const url = "https://example.test/article";
  for (const reason of ["timeout", "transport_error", "non_public_resolution", "invalid_source", "unsupported_content", "http_status", "parse_failed"]) {
    const progress = new ResearchSessions().forRun("fixture");
    const attempts = [];
    const read = async (url, signal, extended) => {
      attempts.push(extended);
      return { status: "unavailable", reason, url, title: "", text: "", truncated: false,
        ...(reason === "http_status" && { httpStatus: 429 }) };
    };
    const check = async (input, signal = AbortSignal.timeout(1000)) =>
      JSON.parse((await fetchPages(read, progress, 1, input, signal)).content);
    const retry = reason === "timeout" || reason === "transport_error";
    const first = await check({ urls: Array.from({ length: 6 }, (_, index) => url + "#" + index) });
    assert.deepEqual(attempts, [true], "a duplicate in a later batch slice must not start a retry");
    assert(first.pages.every(page => page.reason === reason && !!page.retryable === retry));
    await assert.rejects(check({ url }, AbortSignal.abort()), { name: "AbortError" });
    const next = await Promise.all([check({ url }), check({ url }), check({ urls: [url] })]);
    if (reason === "non_public_resolution") {
      assert.match(next[0].next, /DNS.*proxy/);
      assert.match(first.next, /DNS.*proxy/);
    }
    assert.equal(next[0].reused, !retry);
    assert.equal(!!next[0].retried, retry);
    assert.equal(next[0].retryable, false);
    assert(next[1].reused && next[2].pages[0].reused);
    assert(!next[1].retried && !next[2].pages[0].retried);
    assert.equal((await check({ url })).reused, true);
    assert.equal((await check({ url: url + "/other" })).status, "retrieval_budget_exhausted");
    assert.deepEqual(attempts, retry ? [true, false] : [true]);
  }
});

test("reader distinguishes overlap across pages, empty records and transport errors", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const progress = new ResearchSessions().forRun("fixture");
  const pages = [[{id: "a"}], [{id: "a"}, {id: "b"}], [], null];
  const check = async page => {
    const url = "https://example.test/records?page=" + page;
    const records = pages[page];
    const read = async () => ({ status: records ? "ok" : "unavailable", url, title: "", truncated: false,
      text: records ? JSON.stringify({notes: records}) : "", ...(records ? {} : { reason: "http_status", httpStatus: 429 }) });
    return JSON.parse((await fetchPages(read, progress, Infinity, { url }, new AbortController().signal)).content);
  };
  assert.equal((await check(0)).evidence.new, 1);
  assert.deepEqual((await check(1)).evidence, { kind: "records", observed: 2, new: 1 });
  assert.equal((await check(2)).evidence.observed, 0);
  assert.equal((await check(3)).httpStatus, 429);
});

test("record versions track nested fields, retain array order and stay scoped to the endpoint and run", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  let page = 0;
  const check = async (rows, path = "feed", run = "first") => {
    const url = `https://example.test/${path}?page=${++page}`;
    const text = JSON.stringify({ items: rows });
    const read = async () => ({ status: "ok", url, text, title: "", truncated: false });
    const result = await fetchPages(read, sessions.forRun(run), Infinity, { url }, AbortSignal.timeout(1000));
    const receipt = JSON.parse(result.content);
    assert.equal(receipt.untrustedPage.text, text);
    return receipt.evidence.new;
  };
  const before = { id: 1, data: { order: [1, 2], title: "First" } };
  const after = { id: 1, data: { order: [2, 1], title: "First" } };
  assert.equal(await check([before, before]), 1);
  assert.equal(await check([{ data: { title: "First", order: [1, 2] }, id: 1 }]), 0);
  assert.equal(await check([before, after]), 1);
  assert.equal(await check([after, before]), 0);
  assert.equal(await check([before], "other"), 1);
  assert.equal(await check([after], "feed", "second"), 1);
});

test("batch offsets address serialized Unicode records within the native reader limit", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const urls = ["one", "missing", "two", "huge", "beyond"].map(path => "https://example.net/" + path);
  const read = async url => {
    if (url === urls[1]) return { status: "unavailable", reason: "timeout", text: "" };
    const text = url === urls[3] ? "a".repeat(100_000) : '🌲"\\\n湖'.repeat(1200) + url;
    return { status: "ok", url, title: "📚", text, truncated: url === urls[2] };
  };
  const batch = await fetchPages(read, new ResearchSessions().forRun("fixture"), 5, { urls }, AbortSignal.timeout(2000));
  const { pages, next } = JSON.parse(batch.content);
  const raw = batch.artifact.bytes.toString();
  const rows = JSON.parse(raw);
  assert.equal(raw, JSON.stringify(rows));
  assert.match(next, /tail_offset/);
  assert.match(next, /artifact_ids.*position/);
  assert.doesNotMatch(next, /inputs\/1-web-pages/);
  for (const i of [0, 2]) {
    const { offset, tail_offset } = pages[i];
    const chars = [...raw];
    assert.equal(chars.slice(offset, tail_offset + 1000).join(""), JSON.stringify(rows[i]));
    assert(chars.slice(tail_offset, tail_offset + 1000).join("").includes(urls[i]));
  }
  assert.equal(pages[2].truncated, true);
  assert.equal(pages[1].offset, undefined);
  assert(pages[3].offset < 100_000);
  assert.equal(pages[3].tail_offset, undefined);
  assert.equal(pages[4].offset, undefined);
  assert.equal(pages[4].tail_offset, undefined);
});

test("DNS refusals on distinct hosts stop mirror reads for this run and leave no failed attachment", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  const calls = [];
  const read = async url => {
    calls.push(url);
    const ok = url.includes("good.test");
    return { status: ok ? "ok" : "unavailable", reason: ok ? undefined : "non_public_resolution",
      url, title: "", text: ok ? "Evidence" : "", truncated: false };
  };
  const fetch = (params, id = "first") => fetchPages(read, sessions.forRun(id), 16, params, AbortSignal.timeout(1000));
  const good = "https://good.test/";
  await fetch({ url: good });
  const first = await fetch({ urls: ["https://a.test/", "https://a.test/two"] });
  assert.equal(first.artifact, undefined);
  assert.match(JSON.parse(first.content).next, /DNS.*proxy/);
  const batch = await fetch({ urls: Array.from({ length: 12 }, (_, i) => "https://b" + i + ".test/") });
  assert.equal(batch.artifact, undefined);
  assert.match(JSON.parse(batch.content).next, /stop.*mirror/i);
  const before = calls.length;
  assert.ok(before <= 7, "only the already running slice can finish");
  const { pages } = JSON.parse(batch.content);
  assert.equal(pages.filter(p => p.reason === "non_public_resolution").length, 4);
  assert.equal(pages.filter(p => p.reason === "skipped_after_dns_failures").length, 8);
  const blocked = JSON.parse((await fetch({ url: "https://mirror.test/" })).content);
  assert.equal(blocked.reason, "skipped_after_dns_failures");
  assert.equal(blocked.remainingPages, 16 - before);
  assert.equal(JSON.parse((await fetch({ url: good })).content).untrustedPage.text, "Evidence");
  assert.equal(calls.length, before);
  assert.equal(JSON.parse((await fetch({ url: good }, "second")).content).status, "ok");
  assert.equal(calls.length, before + 1);
});

test("the local DSH example registers native reading and scopes downloads to search grants", async t => {
  const { default: example } = await import("../../examples/web-search-plugin.mjs");
  const host = await activatePlugins([{
    id: "local-reader", version: "1", provides: [agentServices.runtime, persistenceServices.store],
    activate(host) {
      host.provide(agentServices.runtime, {
        async readWebpage(url) { return { status: "ok", url, text: "Evidence", title: "Test", truncated: false }; },
        async downloadPublicFile() { return { status: "ok", name: "test.txt", bytes: Buffer.from("ok") }; },
      });
      host.provide(persistenceServices.store, { tools: { enabled: id => new Set(id === "enabled" ? ["web_search"] : []) } });
    },
  }, ...example.plugins]);
  t.after(() => host.close());
  const [{ value: tool }] = host.collect(toolServices.registered);
  const [{ value: download }] = host.collect(toolServices.scoped);
  assert.deepEqual(tool.definitions().map(t => t.name), ["web_search", "fetch_webpage"]);
  const scope = { botId: "enabled", signal: AbortSignal.timeout(3000), runId: randomUUID() };
  const page = await tool.execute("fetch_webpage", { url: "https://example.net" }, scope);
  assert.equal(JSON.parse(page.content).untrustedPage.text, "Evidence");
  assert.deepEqual(download.definitions({ botId: "other" }), []);
  const [offer] = download.definitions(scope);
  assert.equal(offer.definition.name, "download_public_file");
  const result = await download.execute(offer, { url: "https://example.net/test.txt" }, scope);
  assert.equal(result.artifact.bytes.toString(), "ok");
});

test("split DNS suppresses failed hosts, preserves live ones and resets only on fresh successes", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions(), calls = [];
  const read = async url => {
    calls.push(url);
    const ok = new URL(url).hostname === "good.test" && !url.endsWith("/blocked");
    return { status: ok ? "ok" : "unavailable", reason: ok ? undefined : "non_public_resolution",
      url, title: "", text: ok ? "Evidence" : "", truncated: false };
  };
  const get = async (path, run = "split") => JSON.parse((await fetchPages(read, sessions.forRun(run), 12,
    { url: "https://" + path }, AbortSignal.timeout(1000))).content);
  assert.equal((await get("good.test/start")).status, "ok");
  assert.equal((await get("b.test/")).reason, "non_public_resolution");
  assert.equal((await get("B.test./two")).reason, "skipped_after_dns_failures");
  assert.equal((await get("c.test/")).reason, "non_public_resolution");
  assert.equal((await get("c.test/new")).remainingPages, 9);
  assert.equal((await get("good.test/start")).reused, true);
  assert.equal((await get("mirror.test/")).reason, "skipped_after_dns_failures");
  assert.equal(calls.length, 3);
  assert.equal((await get("good.test/next")).status, "ok");
  assert.equal((await get("b.test/again")).reason, "skipped_after_dns_failures");
  assert.equal((await get("another.test/")).reason, "non_public_resolution");
  assert.equal((await get("good.test/blocked")).reason, "non_public_resolution");
  assert.equal((await get("good.test/later")).reason, "skipped_after_dns_failures");
  assert.equal((await get("x.test/", "outage")).reason, "non_public_resolution");
  assert.equal((await get("y.test/", "outage")).reason, "non_public_resolution");
  assert.equal((await get("z.test/", "outage")).reason, "skipped_after_dns_failures");
  assert.equal(calls.length, 8);
});

test("the Bot tool catalog follows search credentials without losing the independent page reader", async t => {
  let key;
  for (const nativeReader of [false, true]) {
    const host = await activatePlugins([
      deepSeekSearchPlugin({ apiKey: () => key }),
      { id: "reader", version: "1", provides: [agentServices.runtime], activate(host) {
        host.provide(agentServices.runtime, { async readWebpage() { assert.fail("discovery cannot fetch a page"); } });
      } },
      webSearchToolPlugin({ nativeReader }),
    ]);
    t.after(() => host.close());
    const [{ value: provider }] = host.collect(toolServices.registered);
    const registry = new ToolRegistry([provider]);
    const enabled = new Set(["web_search", "fetch_webpage"]);
    const reader = nativeReader ? ["fetch_webpage"] : [];
    for (key of [undefined, "fixture", ""]) {
      const expected = key ? ["web_search", ...reader] : reader;
      assert.deepEqual(registry.definitions().map(tool => tool.name), expected);
      assert.equal(registry.has("web_search"), !!key);
      assert.deepEqual(registry.available({}, enabled).map(tool => tool.definition.name), expected);
      assert.deepEqual(registry.available({}, new Set()), []);
    }
  }
});

test("a free batch slot starts a later URL without waiting for the slowest read", async () => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const urls = Array.from({ length: 10 }, (_, n) => "https://example.net/" + n);
  const slow = Promise.withResolvers();
  let active = 0, peak = 0, advanced = false;
  const read = async url => {
    peak = Math.max(peak, ++active);
    if (url === urls[0]) await slow.promise; else await Promise.resolve();
    if (url === urls[4]) advanced = true;
    active--;
    return { status: "ok", url, title: "", text: url, truncated: false };
  };
  const batch = fetchPages(read, new ResearchSessions().forRun("pool"), 10, { urls }, AbortSignal.timeout(2000));
  await new Promise(resolve => setImmediate(resolve));
  const passedSlowRead = advanced;
  slow.resolve();
  const result = await batch;
  assert.equal(passedSlowRead, true);
  assert.equal(peak, 4);
  assert.deepEqual(JSON.parse(result.artifact.bytes.toString()).map(row => row.requestedUrl), urls);
});

test("idle research sessions expire without another request and active runs keep their original budgets", async t => {
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const sessions = new ResearchSessions();
  const first = sessions.forRun("first");
  const second = sessions.forRun("second");
  t.mock.timers.tick(60_000);
  assert.equal(sessions.forRun("second"), second);
  t.mock.timers.tick(14 * 60_000 + 1);
  assert.equal(sessions.runs.has("first"), false);
  assert.equal(sessions.runs.get("second"), second);
  assert.notEqual(sessions.forRun("first"), first);
  sessions.close();
  assert.equal(sessions.runs.size, 0);
  t.mock.timers.tick(16 * 60_000);
  assert.equal(sessions.runs.size, 0);
});

test("cancelled searches release their slot even if the provider ignores abort and rejects late", async t => {
  const { searchTool } = await import("../../packages/web-search/dist/search-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  const progress = sessions.forRun("run");
  const pending = Promise.withResolvers();
  let calls = 0;
  const tool = searchTool({ id: "fixture", async search() {
    if (++calls === 1) return pending.promise;
    return { status: "ok", sources: [] };
  } }, 1, false);
  const stop = new AbortController();
  const request = tool.execute(["test"], stop.signal, progress);
  await new Promise(resolve => setImmediate(resolve));
  stop.abort();
  await assert.rejects(request, { name: "AbortError" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(progress.searches.size, 0);
  assert.equal(JSON.parse((await tool.execute(["test"], t.signal, progress)).content).status, "empty");
  pending.reject(new Error("late"));
  await new Promise(resolve => setImmediate(resolve));
  await tool.execute(["test"], t.signal, progress);
  assert.equal(calls, 2);
  sessions.close();
});

test("structured search bounds cached sources and preserves clipped fields on replay", async t => {
  const { searchTool } = await import("../../packages/web-search/dist/search-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  const progress = sessions.forRun("run");
  const source = { title: "  " + "x".repeat(159) + "  more", date: "  " + "D".repeat(512),
    snippet: " ".repeat(5000) + "文".repeat(419) + "🚀" + "z".repeat(40000), url: "https://example.org/a" };
  const provider = { id: "fixture", async search() { return { status: "ok", sources: [...Array(5).fill(source), { ...source, url: "https://example.org/overflow" }] }; } };
  const tool = searchTool(provider, 1, false);
  const expected = { title: "x".repeat(159) + " ", snippet: "文".repeat(419) + "�", date: "D".repeat(64), url: source.url };
  for (const q of ["term", "TERM"]) {
    const data = JSON.parse((await tool.execute([q], t.signal, progress)).content);
    assert.deepEqual(data.untrustedSources, [expected]);
  }
  const stored = await progress.searches.get("term");
  assert.equal(stored.sources.length, 1);
  assert.deepEqual(stored.sources[0], expected);
  const native = searchTool(provider, 1, true);
  assert((await native.execute(["term"], t.signal)).content.includes("z".repeat(1000)));
  sessions.close();
});

test("batch attachments keep full page text while a reused preview ends at a well-formed boundary", async t => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  const progress = sessions.forRun("run");
  const url = "https://example.org/batch";
  const text = "a".repeat(11999) + "🚀" + "尾".repeat(100000);
  const batch = await fetchPages(async () => ({ status: "ok", title: "", text, url, truncated: false }),
    progress, 1, { urls: [url] }, t.signal);
  assert.equal(JSON.parse(batch.artifact.bytes)[0].untrustedPage.text, text);
  const preview = await fetchPages(() => assert.fail("unexpected reread"), progress, 1, { url }, t.signal);
  const receipt = JSON.parse(preview.content);
  assert.equal(receipt.untrustedPage.text, "a".repeat(11999) + "�");
  assert.equal(receipt.evidence.new, 0);
  assert(receipt.reused && receipt.untrustedPage.truncated);
  sessions.close();
});

test("cancelling an extended read preserves the prior preview and allows a fresh batch", async t => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  t.after(() => sessions.close());
  const progress = sessions.forRun("cancel");
  const url = "https://example.org/article";
  let calls = 0;
  const started = Promise.withResolvers();
  const read = async (url, signal, extended) => {
    if (++calls === 2) {
      started.resolve();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return { status: "ok", url, title: "", text: extended ? "Full" : "Short", truncated: !extended };
  };
  const get = (input, signal = t.signal) => fetchPages(read, progress, 1, input, signal);
  await get({ url });
  const stop = new AbortController();
  const batch = get({ urls: [url] }, stop.signal);
  await started.promise;
  stop.abort();
  await assert.rejects(batch, { name: "AbortError" });
  assert.equal(JSON.parse((await get({ url })).content).untrustedPage?.text, "Short");
  assert.equal(JSON.parse((await get({ url: url + "/other" })).content).status, "retrieval_budget_exhausted");
  assert.equal(JSON.parse((await get({ urls: [url] })).artifact.bytes)[0].untrustedPage.text, "Full");
  assert.equal(calls, 3);
});

test("structured search skips long URLs after interleaving query results", async t => {
  const { searchTool } = await import("../../packages/web-search/dist/search-tool.js");
  const tool = searchTool({ id: "fixture", async search(query) {
    const paths = query === "a" ? ["x".repeat(800), "a"] : ["b"];
    return { status: "ok", sources: paths.map(title => ({ title, url: "https://example.org/" + title })) };
  } }, 2, false);
  const data = JSON.parse((await tool.execute(["a", "b"], t.signal)).content);
  assert.deepEqual(data.untrustedSources.map(source => source.title), ["b", "a"]);
});

test("search clears completed deadlines and releases timed-out queries without provider cooperation", async t => {
  const { searchTool } = await import("../../packages/web-search/dist/search-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sessions = new ResearchSessions();
  t.after(() => sessions.close());
  const progress = sessions.forRun("timeout");
  const signals = [];
  const tool = searchTool({ id: "fixture", async search(query, limit, signal) {
    signals.push(signal);
    if (signals.length === 2) return new Promise(() => {});
    return { status: "ok", sources: [] };
  } }, 2, false);
  const run = query => tool.execute([query], t.signal, progress).then(reply => JSON.parse(reply.content).status);
  assert.equal(await run("fast"), "empty");
  const pending = run("slow");
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].reason?.name, "TimeoutError");
  assert.equal(await pending, "unavailable");
  assert.equal(await run("slow"), "empty");
  assert.equal(signals.length, 3);
});

test("cancelling a shared page wait leaves the original read usable", async t => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  t.after(() => sessions.close());
  const progress = sessions.forRun("shared");
  const url = "https://example.org/shared";
  const reply = Promise.withResolvers();
  let calls = 0;
  const get = (input, signal) => fetchPages(() => { calls++; return reply.promise; }, progress, 1, input, signal);
  const original = get({ url }, t.signal);
  const stop = new AbortController();
  const waiting = [get({ url }, stop.signal), get({ urls: [url] }, stop.signal)];
  stop.abort();
  const aborted = Promise.all(waiting.map(request => assert.rejects(request, { name: "AbortError" })));
  const cancelled = await Promise.race([aborted.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))]);
  reply.resolve({ status: "ok", title: "", text: "Result", url, truncated: false });
  await aborted;
  assert.equal(cancelled, true);
  assert.equal(JSON.parse((await original).content).untrustedPage.text, "Result");
  assert.equal(JSON.parse((await get({ url }, t.signal)).content).reused, true);
  assert.equal(calls, 1);
});

test("long research pages large extracts without losing searchable text or crossing task boundaries", async t => {
  const { fetchPages } = await import("../../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const { toolReply, ToolResultPages } = await import("../../packages/execution/dist/tool-results.js");
  const sessions = new ResearchSessions();
  t.after(() => sessions.close());
  const read = async url => ({ status: "ok", url, title: "Report", truncated: false,
    text: "🐬".repeat(5400) + "correction " + url });
  const id = "12345678-1234-1234-1234-123456789abc";
  async function get(index, run = "first") {
    const url = "https://example.test/" + index;
    const { content } = await fetchPages(read, sessions.forRun(run), Infinity, { url }, t.signal);
    return { name: "fetch_webpage", status: "complete", effect: "read", id, content };
  }
  const first = await get(0);
  assert.equal(toolReply(first, true), first.content);
  for (let i = 1; i <= 12; i++) await get(i);
  const call = await get(13);
  assert.equal(toolReply(call, false), call.content);
  assert.equal(toolReply({ ...call, hostWait: true }, true), call.content);
  assert.equal(toolReply({ ...call, name: "other" }, true), call.content);
  const fresh = await get(14, "other");
  assert.equal(toolReply(fresh, true), fresh.content);
  const preview = JSON.parse(toolReply(call, true));
  assert.equal(preview.status, "partial");
  assert.equal(preview.result_id, id);
  assert.ok(preview.text.length <= 3000);
  const reader = new ToolResultPages({ tools: {
    completedCall: (run, key) => run === "first" && key === id ? call : undefined,
    completedResult: () => undefined,
  } });
  const page = async (offset, find, runId = "first") => JSON.parse((await reader.execute({},
    { result_id: id, offset, find }, { runId, signal: t.signal })).content);
  assert.match((await page(0, "correction")).text, /correction https:\/\/example.test\/13/);
  assert.equal((await page(0, undefined, "other")).error, "tool_result_unavailable");
  let text = preview.text, cursor = preview.next_offset;
  while (cursor !== null) {
    const next = await page(cursor);
    text += next.text;
    cursor = next.next_offset;
  }
  assert.equal(text, call.content);
});

test("web benchmark preflight requires actual sources and redacts diagnostics", async () => {
  const { requireSearch } = await import("../support/search-preflight.mjs");
  const pass = async reply => requireSearch({ async search() { return reply; } });
  await pass({ status: "ok", sources: [{ title: "Docs", url: "https://docs.python.org/" }] });
  await assert.rejects(pass({ status: "ok", sources: [] }), /no verified source/);
  await assert.rejects(pass({ status: "unavailable", httpStatus: 402, sources: [] }), /HTTP 402/);
  await assert.rejects(requireSearch({ async search() { throw Error("private diagnostic"); } }),
    error => error.message.includes("withheld") && !error.message.includes("private"));
});

test("web preflight checks extracted text, falls back once and withholds network diagnostics", async () => {
  const { requirePageRead } = await import("../support/search-preflight.mjs");
  const urls = [];
  await requirePageRead({ async readWebpage(url, signal) {
    assert.ok(signal instanceof AbortSignal);
    urls.push(url);
    if (urls.length === 1) return { status: "ok", text: "Proxy login required" };
    return { status: "ok", text: "Python is a programming language" };
  } });
  assert.deepEqual(urls.map(url => new URL(url).hostname), ["docs.python.org", "en.wikipedia.org"]);
  let calls = 0;
  await requirePageRead({ async readWebpage() { calls++; return { status: "ok", text: "Python 3 documentation" }; } });
  assert.equal(calls, 1);
  await assert.rejects(requirePageRead({ async readWebpage() {
    if (++calls === 2) throw Error("private diagnostic");
    return { status: "unavailable", text: "Python programming language" };
  } }), error => /withheld/.test(error.message) && !error.message.includes("private"));
  assert.equal(calls, 3);
});

test("DSH search isolates access failures per run without exposing upstream diagnostics", async t => {
  const { dshDeepSeekSearchPlugin } = await import("../../packages/web-search/dist/index.js");
  let calls = 0;
  const server = await startFakeModel(t, (body, res) => {
    calls++;
    const code = Number(body.messages[0].content[0].text.split(" ").at(-1));
    res.writeHead(code);
    res.end(JSON.stringify({ error: { message: "private diagnostic" } }));
  });
  const host = await activatePlugins([
    dshDeepSeekSearchPlugin({ apiKey: () => "fixture", baseURL: server.origin }),
    webSearchToolPlugin({ dshOutput: true }),
  ]);
  t.after(() => host.close());
  const [{ value: tool }] = host.collect(toolServices.registered);
  const search = async (runId, code) => {
    const { content } = await tool.execute("web_search", { queries: [String(code)] }, { runId, signal: t.signal });
    assert.doesNotMatch(content, /private diagnostic/);
    return JSON.parse(content);
  };
  for (const status of [401, 402, 403]) {
    const run = randomUUID();
    assert.equal((await search(run, status)).httpStatus, status);
    for (let i = 0; i < 12; i++) {
      const reply = await search(run, 422);
      assert.equal(reply.httpStatus, status);
      assert.match(reply.next, /blocker/);
    }
  }
  assert.equal(calls, 3);
  const run = randomUUID();
  for (let i = 0; i < 5; i++) assert.equal((await search(run, 422)).httpStatus, 422);
  assert.equal(calls, 6);
});

test("search shares a transient retry, cools down on repeated failures and respects cancellation", async t => {
  const { searchTool } = await import("../../packages/web-search/dist/search-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const sessions = new ResearchSessions();
  t.after(() => sessions.close());
  const progress = sessions.forRun("run");
  let calls = 0;
  const tool = searchTool({ async search(query) {
    calls++;
    if (calls === 2) return { status: "ok", sources: [{ url: "https://example.org", title: "ok" }] };
    return { status: "unavailable", httpStatus: Number(query), sources: [] };
  } }, 12, false);
  const run = async (query, signal = t.signal) => JSON.parse((await tool.execute([query], signal, progress)).content);
  const replies = await Promise.all([run("503"), run("503")]);
  assert(replies.every(r => r.status === "ok"));
  assert.equal(calls, 2);
  assert.equal((await run("429")).httpStatus, 429);
  assert.equal(calls, 4);
  assert.equal((await run("500")).httpStatus, 429);
  assert.equal((await run("503")).status, "ok");
  assert.equal(calls, 4);
  progress.health.retryAfter = 0.1;
  await assert.rejects(run("500", AbortSignal.timeout(100)), { name: "TimeoutError" });
  assert.equal(calls, 5);
  assert(!progress.searches.has("500"));
});

test("research comparison varies only the two independent run limits", async t => {
  const { budgetExtension, researchBudget } = await import("../support/official/research-budget.mjs");
  assert.throws(() => researchBudget("unknown"));
  for (const [arm, queries, pages] of [["control", 12, 16], ["expanded", 24, 32]]) {
    let calls = 0, reads = 0;
    const host = await activatePlugins([{
      id: "budget-source", version: "1", provides: [agentServices.runtime, webSearchService],
      activate(host) {
        host.provide(agentServices.runtime, { async readWebpage(url) {
          reads++;
          return { status: "ok", url, title: "Source", text: "Evidence", truncated: false };
        } });
        host.provide(webSearchService, { id: "fixture", async search() {
          calls++;
          return { status: "ok", sources: [{ url: "https://example.net/", title: "Source", snippet: "Evidence" }] };
        } });
      },
    }, ...budgetExtension(arm).plugins]);
    t.after(() => host.close());
    const [{ value: provider }] = host.collect(toolServices.registered);
    const context = { runId: randomUUID(), signal: t.signal };
    const run = async (name, args) => (await provider.execute(name, args, context)).content;
    for (let i = 0; i <= queries; i++) {
      const result = await run("web_search", { queries: ["source " + i] });
      assert.equal(result.includes("retrieval_budget_exhausted"), i === queries);
    }
    for (let i = 0; i <= pages; i++) {
      const result = await run("fetch_webpage", { url: "https://example.net/" + i });
      assert.equal(result.includes("retrieval_budget_exhausted"), i === pages);
    }
    assert.equal(calls, queries);
    assert.equal(reads, pages);
  }
});

test("mixed search quota keeps cached evidence and accounts for skipped queries exactly once", async t => {
  const { searchTool } = await import("../../packages/web-search/dist/search-tool.js");
  const { ResearchSessions } = await import("../../packages/web-search/dist/research-progress.js");
  const { evidenceOutcomes } = await import("../support/gaia-run-evidence.mjs");
  for (const native of [true, false]) {
    const sessions = new ResearchSessions(), progress = sessions.forRun("demo"), sent = [];
    t.after(() => sessions.close());
    const tool = searchTool({ id: "test", async search(q) {
      sent.push(q);
      return { status: "ok", sources: [{ url: "https://example.org/" + q, title: "Example", snippet: "Text" }] };
    } }, 2, native);
    const ask = async queries => (await tool.execute(queries, t.signal, progress)).content;
    const first = await ask(["one"]);
    const mixed = await ask(["one", "two", "three"]);
    const cached = await ask(["one", "four"]);
    const blocked = await ask(["five", "six"]);
    assert.deepEqual(sent, ["one", "two"]);
    const { research } = JSON.parse(mixed);
    assert.deepEqual([research.admittedQueries, research.reusedQueries, research.omittedQueries], [2, 1, 1]);
    assert.ok(!mixed.includes("Refine the query"));
    const evidence = evidenceOutcomes({ state: "succeeded" }, [first, mixed, cached, blocked].map(content =>
      ({ name: "web_search", status: "complete", content })));
    assert.equal(evidence.omittedQueries, 4);
    assert.equal(evidence.partialBudgetCalls, 2);
    assert.equal(evidence.research.budgetExhausted, 3);
    const s = evidence.searchOutcomes;
    assert.deepEqual([s.distinct, s.repeated, s.budget_exhausted, s.unknown], [2, 1, 1, 0]);
  }
});
