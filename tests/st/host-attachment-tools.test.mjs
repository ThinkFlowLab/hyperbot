import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { agentServices } from "../../packages/core/dist/index.js";
import { trustedHostExecutionPlugin } from "../../packages/execution/dist/index.js";
import { AttachmentTools } from "../../packages/execution/dist/task-materials.js";
import { createApi } from "../../packages/http/dist/index.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";
import { uploadMediaType } from "../../packages/persistence/dist/artifact-media.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { webSearchService, webSearchToolPlugin } from "../../packages/web-search/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { spawnWorker } from "../support/process.mjs";

test("web grants make generated attachments readable from the first call in ordinary and hosted runs", () => {
  const enabled = new Set();
  const store = {
    tools: { enabled: () => enabled, artifacts: () => [] },
    hostSubmittedTools: () => [{ name: "read_project_artifact" }],
    authorizedInputArtifacts: () => [],
  };
  const reader = new AttachmentTools(store, {});
  const scope = { botId: "bot", runId: "run" };
  assert.deepEqual(reader.definitions(scope), []);
  for (const grant of ["fetch_webpage", "web_search"]) {
    enabled.add(grant);
    const [offer] = reader.definitions(scope);
    assert.equal(offer.definition.name, "read_artifact");
    assert.equal(offer.definition.discovery, "eager");
    assert.match(offer.definition.description, /JSON/);
    assert.doesNotMatch(offer.definition.description, /Office|PDF|desktop/i);
    enabled.clear();
    assert.deepEqual(reader.definitions(scope), []);
  }
  enabled.add("web_search");
  const hosted = reader.definitions({ ...scope, hostExecution: { toolCatalog: { id: "host-tools", version: "1" } } });
  assert.deepEqual(hosted.map(offer => offer.definition.name), ["read_artifact"]);
});

test("a submitted reader can claim read_artifact while a native reader handles the batch", { timeout: 30_000 },
  t => checkReaders(t, "read_artifact", "read_hyperbot_artifact"));

test("native batch attachments use read_artifact when the host names its project reader separately", { timeout: 30_000 },
  t => checkReaders(t, "read_project_artifact", "read_artifact"));

test("a hosted report keeps the original result ID when page size exceeds the inline limit", { timeout: 30_000 },
  t => checkReaders(t, "read_project_artifact", "read_artifact", true));

async function checkReaders(t, hostReader, nativeReader, longReport = false) {
  const report = longReport ? "Line: 💡\n".repeat(900) + "End of report." : "Host-side report.";
  const pages = [];
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-batch-resume-"));
  const database = join(directory, "state.sqlite");
  const store = new Store(database);
  const app = store.access.createApplication("Host", ["bots", "host-executions"]);
  const owner = store.access.createServicePrincipal("Host user", localOwnerId);
  const token = store.access.issueCredential(app.id, owner.id).token;
  const bot = store.createBot("Reader", "Use the given public sources.", owner.id, null, ["fetch_webpage", "web_search"]);
  store.close();

  const requests = [];
  const seek = nativeReader === "read_hyperbot_artifact";
  let artifactId, tail;
  const model = await startFakeModel(t, (body, res) => {
    requests.push(body);
    const result = body.messages.filter(message => message.role === "tool").at(-1);
    const nth = requests.length;
    const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [
      { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] });
    let reply;
    if (nth === 1) {
      reply = call("batch-read", "fetch_webpage", { urls: ["https://example.net/a", "https://example.net/b"] });
    } else if (nth === 2) {
      artifactId = result?.content.match(/^Artifact ID: ([a-f0-9-]{36})/)?.[1];
      const summary = JSON.parse(result.content.slice(result.content.indexOf("\n") + 1));
      tail = summary.pages[1].tail_offset;
      reply = call("after-batch", "web_search", { queries: ["Find the next source"] });
    } else if (nth === 3) {
      reply = call("native-read", nativeReader, { artifact_id: artifactId, offset: tail });
    } else if (nth === 4) {
      reply = call("host-read", hostReader, { host_path: "report.md" });
    } else if (longReport) {
      const page = JSON.parse(result.content);
      pages.push(page);
      reply = page.next_offset && pages.length < 10
        ? call("page-" + nth, "read_tool_result", { result_id: page.result_id, offset: page.next_offset })
        : { role: "assistant", content: "Read both attachments." };
    } else {
      reply = { role: "assistant", content: "Read both attachments." };
    }
    modelReply(res, body, reply, { id: randomUUID(), model: "fixture" });
  });
  const gatewayUrl = model.origin + "/gateway/";
  const workerToken = randomUUID();
  const worker = await spawnWorker(t, workerToken, { name: "fixture", url: gatewayUrl });

  const fixtures = {
    id: "batch-resume-search", version: "1", provides: [webSearchService],
    activate(host) {
      host.provide(webSearchService, { id: "fixture", async search() {
        return { status: "ok", sources: [{ url: "https://example.net/c", title: "Next", snippet: "One more page" }] };
      } });
    },
  };
  const pagePlugin = webSearchToolPlugin({ nativeReader: true });
  const reader = { async readWebpage(url) {
    const text = seek ? "Earlier text. ".repeat(600) + "Web evidence " + url : "Web evidence";
    return { status: "ok", url, title: "Fixture", text, truncated: false };
  } };
  const webTools = { ...pagePlugin, activate(host) {
    return pagePlugin.activate({ ...host, get: (service) => service.id === agentServices.runtime.id ? reader : host.get(service) });
  } };
  const catalog = { id: "host-tools", version: "1" };
  const profile = trustedHostExecutionPlugin([{
    id: "host", version: "1", appId: app.id, userId: owner.id, botId: bot.id,
    submittedToolCatalogs: [catalog],
    modelRoutes: [{ id: "fixture", version: "1", mode: "execution", baseUrl: gatewayUrl, apiKey: "fixture" }],
  }]);
  const runtime = await activateHyperbotProfile({ database, profile: "minimal",
    worker: { url: worker.address, token: workerToken }, plugins: [profile, fixtures, webTools] });
  const api = createApi({ ...runtime.execution, modelCatalog: runtime.modelCatalog,
    token: randomUUID(), closeStoreOnClose: false, logger: false });
  api.addHook("onClose", () => runtime.host.close());
  t.after(async () => { await api.close(); await rm(directory, { recursive: true, force: true }); });
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), token);
  const execution = await client.submitHostExecution({ version: 1, externalId: "batch-continue", input: "Read two pages and keep going.",
    ...(longReport && { toolResultLimits: { inlineLimit: 2048, pageSize: 3000 } }),
    modelRoute: "fixture", model: { id: "fixture", acceptsImages: false }, toolCatalog: catalog,
    tools: [{ name: hostReader, description: "Read a host-only artifact.", parameters: {
      type: "object", properties: { host_path: { type: "string" } }, required: ["host_path"], additionalProperties: false,
    } }],
    context: { revision: "fixture-v1", history: [] } });
  let claimCount = 0;
  for await (const event of client.hostExecutionEvents(execution.externalId, 0, AbortSignal.timeout(12_000))) {
    if (event.type !== "tool.waiting") continue;
    assert.equal(event.wait.requiresClaim, true);
    const claimant = randomUUID();
    const claim = await client.claimHostTool(execution.externalId, event.wait.callId, claimant);
    assert.equal(claim.name, hostReader);
    assert.deepEqual(claim.parameters, { host_path: "report.md" });
    await client.resolveHostTool(execution.externalId, event.wait.callId, { claimant, ok: true, content: report });
    claimCount += 1;
  }
  const result = await client.waitForRun(execution.run.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(result.state, "succeeded", worker.diagnostics());
  assert.equal(result.output, "Read both attachments.");
  assert.equal(claimCount, 1);
  assert.equal(requests.length, longReport ? 4 + pages.length : 5);
  assert.ok(artifactId);
  const outputFor = (id) => requests.at(-1).messages.find(message => message.role === "tool" && message.tool_call_id === id)?.content;
  assert.match(outputFor("native-read"), /Web evidence/);
  if (seek) {
    assert(tail > 12_000);
    assert(JSON.parse(outputFor("native-read")).text.includes("Web evidence https://example.net/b"));
  } else assert.equal(tail, undefined);
  if (longReport) {
    assert(pages.length > 1);
    assert.equal(new Set(pages.map(page => page.result_id)).size, 1);
    assert.equal(pages.at(-1).next_offset, null);
    assert.equal(pages.map(page => page.text).join(""), report);
    assert(requests.slice(4).every(body => body.messages.findLast(m => m.role === "tool").content.length <= 2048));
  } else assert.equal(outputFor("host-read"), report);
  for (const body of requests.slice(0, 4)) {
    const names = body.tools.map(tool => tool.function.name);
    assert.equal(names.filter(name => name === hostReader).length, 1);
    assert.equal(names.filter(name => name === nativeReader).length, 1);
    const { description, parameters } = body.tools.find(tool => tool.function.name === nativeReader).function;
    assert.equal(parameters.properties.find.maxLength, 80);
    assert.match(description, /JSON/);
    assert.match(description, /next_offset/);
    if (nativeReader === "read_artifact") assert.ok(!names.includes("read_hyperbot_artifact"));
  }
}

test("plain text paging preserves Unicode and stops before an invalid continuation", async () => {
  const id = randomUUID();
  let bytes;
  let available = true;
  const store = {
    tools: { enabled: () => new Set(), artifacts: () => [], readContent: () => bytes },
    authorizedInputArtifacts: () => available ? [{ id, name: "report.txt", mediaType: "text/plain", size: bytes.length }] : [],
  };
  const reader = new AttachmentTools(store, {});
  const scope = { botId: "bot", runId: "run", signal: new AbortController().signal };
  const load = (offset) => reader.execute(tool, { artifact_id: id, offset }, scope).then(r => JSON.parse(r.content));
  const page = "🐬".repeat(6000);
  store.hostExecutionRequest = () => ({ toolResultLimits: { inlineLimit: 16384 } });
  bytes = Buffer.from("\uFEFF" + page.repeat(18) + "extra");
  const [tool] = reader.definitions(scope);
  const max = tool.definition.parameters.properties.offset.maximum;
  assert.equal(max, 100_000);
  assert.deepEqual(await load(0), { text: page, next_offset: 6000 });
  assert.deepEqual(await load(max - 6000), { text: page, next_offset: max });
  assert.deepEqual(await load(max), { text: page, next_offset: null, truncated: true });
  assert.deepEqual(await load(max - 1), { text: page, next_offset: null, truncated: true });
  bytes = Buffer.from("a".repeat(max) + page);
  assert.deepEqual(await load(max), { text: page, next_offset: null });
  bytes = Buffer.from("one");
  assert.deepEqual(await load(0), { text: "one", next_offset: null });
  assert.deepEqual(await load(3), { text: "", next_offset: null });
  available = false;
  await assert.rejects(load(0), /unavailable to this task/);
});

test("JSON text reads preserve stored metadata, offsets and the host inline limit", async () => {
  const id = randomUUID();
  const file = { id, name: "map.GEOJSON", mediaType: "application/octet-stream" };
  let bytes, inlineLimit;
  const store = {
    tools: { artifacts: () => [], readContent: () => bytes },
    hostExecutionRequest: () => inlineLimit && { toolResultLimits: { inlineLimit } },
    authorizedInputArtifacts: () => [{ ...file, size: bytes.length }],
  };
  const reader = new AttachmentTools(store, {});
  const scope = { runId: "run", signal: AbortSignal.timeout(4_000) };
  const read = async (offset = 0) => JSON.parse((await reader.execute({}, { artifact_id: id, offset }, scope)).content);
  const data = JSON.stringify({ label: "湖🐬".repeat(1200), count: 0, active: false });
  for (const extension of ["json", "JSONLD", "geojson", "jsonl", "ndjson"]) {
    file.name = "records." + extension;
    bytes = Buffer.from("\uFEFF" + data);
    assert.equal(uploadMediaType(file.name, bytes), "text/plain");
    assert.deepEqual(await read(), { text: data, next_offset: null });
    assert.equal(file.mediaType, "application/octet-stream");
    assert.deepEqual(await read(1000), { text: [...data].slice(1000).join(""), next_offset: null });
    for (const invalid of [Buffer.from([0xff]), Buffer.from("safe\0hidden")]) {
      bytes = invalid;
      assert.equal(uploadMediaType(file.name, bytes), "application/octet-stream");
      assert.equal((await read()).media_type, "application/octet-stream");
    }
  }
  bytes = Buffer.from(data);
  inlineLimit = 2048;
  const first = await read();
  assert(first.next_offset > 1000);
  assert.equal(first.text + (await read(first.next_offset)).text, data);
  inlineLimit = undefined;
  bytes = Buffer.from(JSON.stringify("x".repeat(5998)));
  assert.equal((await read()).next_offset, null);
  bytes = Buffer.from(JSON.stringify("x".repeat(5999)));
  assert.equal((await read()).next_offset, 6000);
  bytes = Buffer.from(JSON.stringify("\n".repeat(2200)));
  assert.equal((await read()).next_offset, null);
  bytes = Buffer.from(JSON.stringify("\n".repeat(2800)));
  assert.deepEqual(await read(), { text: bytes.toString(), next_offset: null });
  inlineLimit = 8192;
  const escaped = await read();
  assert(escaped.next_offset > 1000);
  assert.equal(escaped.text + (await read(escaped.next_offset)).text, bytes.toString());
  file.name = "unknown.binary";
  assert.equal((await read()).media_type, "application/octet-stream");
});

test("20 KiB text reads fit the inline envelope and find uses literal Unicode offsets", async () => {
  const id = randomUUID();
  let inlineLimit = 8192, data = "x".repeat(20480);
  const store = {
    tools: { artifacts: () => [], readContent: () => Buffer.from(data) },
    authorizedInputArtifacts: () => [{ id, name: "web-pages.json", mediaType: "text/plain", size: Buffer.byteLength(data) }],
    hostExecutionRequest: () => ({ toolResultLimits: { inlineLimit } }),
  };
  const reader = new AttachmentTools(store, {});
  const scope = { runId: "run", signal: AbortSignal.timeout(4000) };
  async function load(offset = 0, find) {
    const { content } = await reader.execute({}, { artifact_id: id, offset, find }, scope);
    assert(content.length <= inlineLimit);
    return JSON.parse(content);
  }
  let copy = "", pages = 0;
  while (pages < 5) {
    const result = await load(copy.length);
    copy += result.text;
    pages++;
    if (result.next_offset === null) break;
    assert.equal(result.next_offset, copy.length);
  }
  assert.equal(copy, data);
  assert.equal(pages, 4);
  inlineLimit = 1024;
  data = "🐬".repeat(7100) + "lead [Tag.1]" + "\u0001".repeat(2400);
  const hit = await load(400, "[tag.1]");
  assert.match(hit.text, /lead \[Tag\.1\]/);
  assert.equal(hit.next_offset, 7105 - 64 + [...hit.text].length);
  assert.equal((await load(hit.next_offset)).text[0], "\u0001");
  assert.equal((await load(0, "[tagx1]")).status, "not_found");
  assert.equal((await load(7106, "[tag.1]")).status, "not_found");
  data = "x".repeat(100000) + "boundary";
  assert.match((await load(0, "boundary")).text, /boundary/);
  assert.equal((await load(0, "oundary")).status, "not_found");
});

test("native document pages remain valid JSON and resume at the first omitted code point under a small limit", async () => {
  const id = randomUUID(), inlineLimit = 1024;
  const text = '🐬\n"\u0001'.repeat(350) + "end";
  const store = {
    tools: { artifacts: () => [], readContent: () => Buffer.from("fixture") },
    authorizedInputArtifacts: () => [{ id, name: "ledger.zip", mediaType: "application/octet-stream", size: 7 }],
    hostExecutionRequest: () => ({ toolResultLimits: { inlineLimit } }),
  };
  const reader = new AttachmentTools(store, {}, {
    id: "agent-core-attachment-reader", supports: () => true,
    read: (_ref, _bytes, offset, _signal, member) => {
      assert.equal(member, "totals.csv");
      return { text: [...text].slice(offset).join(""), nextOffset: null, truncated: true };
    },
  });
  let seen = "";
  for (let page = 0; page < 10; page++) {
    const { content } = await reader.execute({}, { artifact_id: id, member: "totals.csv", offset: [...seen].length },
      { runId: "run", signal: AbortSignal.timeout(3000) });
    assert(content.length <= inlineLimit);
    const data = JSON.parse(content);
    assert.equal(data.truncated, true);
    assert(data.text.length);
    seen += data.text;
    if (data.next_offset === null) break;
    assert.equal(data.next_offset, [...seen].length);
  }
  assert.equal(seen, text);
});
