import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { agentServices, toolServices } from "../../packages/core/dist/index.js";
import { mcpPlugin } from "../../packages/mcp/dist/index.js";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { bulletinUri, mcpFixture, resourceToolName } from "../support/mcp.mjs";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { spawnApi, spawnWorker, stop } from "../support/process.mjs";

test("native MCP tools enforce grants, approvals, server schema and single write submission", { timeout: 85_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-mcp-test-"));
  const fixture = await mcpFixture(directory, { withResource: true });
  fixture.state.metadata = "original";
  const token = randomBytes(32).toString("hex");
  const workerToken = randomBytes(32).toString("hex");
  let worker, server;
  const model = await startFakeModel(t, (body, response) => {
    const reply = body.messages.findLast(({ role }) => role === "tool");
    const input = body.messages.findLast(({ role }) => role === "user").content;
    const tool = input.includes("Append") ? "mcp_bulletin_append" : input.includes("Read notes") ? resourceToolName : "mcp_bulletin_read";
    const offered = body.tools?.some(({ function: entry }) => entry.name === tool);
    const schema = body.tools?.find(({ function: entry }) => entry.name === "mcp_bulletin_read")?.function.parameters;
    if (schema) {
      assert.equal(schema.$schema, undefined);
      assert.equal(schema.$comment, undefined);
      assert.equal(schema.properties.title.examples, undefined);
      assert.equal(schema.properties.title.minLength, 3);
      assert.equal(schema.additionalProperties, false);
    }
    const message = offered && !reply ? {
      role: "assistant", content: null, tool_calls: [{
        id: "call-bulletin", type: "function", function: { name: tool,
          arguments: tool.endsWith("_append") ? '{"text":"First bulletin entry."}' : "{}" },
      }],
    } : { role: "assistant", content: reply?.content ?? "Unavailable." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture-mcp" });
  });
  t.after(async () => {
    if (server) await stop(server.child);
    if (worker) await stop(worker.child);
    await new Promise((resolve) => fixture.server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  worker = await spawnWorker(t, workerToken, { name: "fixture-mcp", url: model.url, key: "loopback-fixture" });
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  await assert.rejects(runtime.discoverMcp({ name: "redirect", url: `http://127.0.0.1:${fixture.server.address().port}/redirect` },
    ["read"], AbortSignal.timeout(12_000)));
  assert.equal(fixture.state.redirectedRequests, 0);
  const launch = () => spawnApi(t, worker, { api: token, worker: workerToken }, fixture.database, { HYPERBOT_PROFILE: fixture.profile });
  server = await launch();
  let client = new HyperbotClient(server.address, token);
  const permissions = await client.permissions();
  const rules = permissions.find(row => row.botId === fixture.allowed.id).rules;
  assert.equal(permissions.find(row => row.botId === fixture.other.id).rules, undefined);
  assert(rules.some(r => r.provider === "mcp" && r.resource && r.tool === resourceToolName && r.effect === "read"));
  assert(rules.some(r => r.server === "bulletin" && !r.resource && r.effect === "write"));
  assert(!JSON.stringify(rules).includes("://"));
  const create = (input, bot = fixture.allowed) => client.createRun(bot.id, input, randomUUID());
  const wait = (id) => client.waitForRun(id, undefined, AbortSignal.timeout(25_000));
  async function pendingWrite() {
    const run = await create("Append a bulletin entry.");
    const signal = AbortSignal.timeout(8_000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(30, undefined, { signal });
    assert.equal(action.kind, "approval");
    assert.equal(action.toolName, "mcp_bulletin_append");
    return { run, action };
  }

  const read = await wait((await create("Read the bulletin.")).id);
  assert.equal(read.output, "Notes from MCP.");
  const [{ id, server: name, runId }] = (await client.mcpCalls()).entries;
  assert.deepEqual([name, runId], ["bulletin", read.id]);
  assert.deepEqual((await client.mcpCalls(id)).entries, []);
  await assert.rejects(client.mcpCalls(-1), { status: 400 });
  const app = await client.createApplication("Other app", ["bots"]);
  const user = await client.createUser("Other user");
  const other = new HyperbotClient(server.address, await client.issueAppCredential(app.id, user.id));
  assert.deepEqual((await other.mcpCalls()).entries, []);
  const denied = await wait((await create("Read the bulletin.", fixture.other)).id);
  assert.equal(denied.output, "Unavailable.");
  assert.equal(fixture.state.reads, 1);
  assert.equal((await wait((await create("Read notes.")).id)).output, "Notes from MCP.");
  assert.equal((await wait((await create("Read notes.", fixture.other)).id)).output, "Unavailable.");
  fixture.state.resourceChanged = true;
  assert.match((await wait((await create("Read notes.")).id)).output, /tool definition changed/i);
  assert.deepEqual(fixture.state.resourceReads, [bulletinUri]);

  fixture.state.readDelayMs = 5_200;
  const slowRead = await wait((await create("Read the slow bulletin.")).id);
  assert.equal(slowRead.output, "Notes from MCP.");
  assert.equal(fixture.state.reads, 2, "deliver the slow read with one MCP submission");
  fixture.state.readDelayMs = 0;

  fixture.state.readResult = { isError: true, content: [{ type: "text", text: "Read failed." }], structuredContent: {
    error: { code: "IDENTIFIER_REQUIRED", message: "Use record ID DOC-73. Echo: fixture-mcp, password=private-value. Visit https://example.test/?token=echoed." },
  } };
  const failure = JSON.parse((await wait((await create("Read the bulletin by title.")).id)).output);
  assert.equal(failure.error, "tool_read_failed");
  assert.equal(failure.upstream_code, "IDENTIFIER_REQUIRED");
  assert.match(failure.upstream_reason, /^Use record ID DOC-73\./);
  assert.doesNotMatch(failure.upstream_reason, /fixture-mcp|private-value|echoed/);
  assert.match(failure.hyperbot_read_receipt, /read failed/);
  assert.equal(fixture.state.reads, 3, "an explicit failure should have only one submission");

  fixture.state.readResult = { isError: true, structuredContent: { code: 400 },
    content: [{ type: "text", text: `Use record ID DOC-73. ${"detail ".repeat(100)}` }] };
  const textFailure = JSON.parse((await wait((await create("Read another bulletin by title.")).id)).output);
  assert.equal(textFailure.upstream_code, "400");
  assert.match(textFailure.upstream_reason, /^Use record ID DOC-73\./);
  assert.equal(textFailure.upstream_reason.length, 512);

  fixture.state.readResult = { content: [{ type: "text", text: '{"count":0,"results":[]}' }] };
  const empty = JSON.parse((await wait((await create("Read the empty bulletin.")).id)).output);
  assert.equal(empty.count, 0);
  assert.match(empty.hyperbot_read_receipt, /empty result/);
  assert.equal(empty.error, undefined);

  fixture.state.readResult = undefined;
  fixture.state.readDelayMs = 11_200;
  const timedOut = JSON.parse((await wait((await create("Read the delayed bulletin.")).id)).output);
  assert.equal(timedOut.error, "tool_read_failed");
  assert.equal(timedOut.upstream_reason, undefined);
  assert.equal(timedOut.upstream_code, undefined);
  assert.equal(fixture.state.reads, 6, "a timed-out MCP read should have only one submission");
  fixture.state.readDelayMs = 0;

  const pending = await pendingWrite();
  assert.equal(fixture.state.writes.length, 0);
  const log = await client.mcpCalls(id);
  assert.ok(log.entries.some(c => c.status === "tool-error"));
  assert.ok(!log.entries.some(c => c.runId === pending.run.id));
  assert.doesNotMatch(JSON.stringify(log), /private-value|echoed|DOC-73|bulletin entry|Notes from/);
  await stop(server.child);
  server = await launch();
  client = new HyperbotClient(server.address, token);
  assert.deepEqual((await client.mcpCalls()).entries, []);
  await client.resolveAction(pending.action.id, { decision: "approve" });
  assert.equal((await wait(pending.run.id)).output, "Bulletin updated.");
  assert.deepEqual(fixture.state.writes, ["First bulletin entry."]);

  const writes = await client.mcpCalls();
  assert.deepEqual(writes.entries.map(e => e.argKeys), [["text"]]);
  assert.doesNotMatch(JSON.stringify(writes), /First bulletin entry/);
  const changed = await pendingWrite();
  fixture.state.schemaChanged = true;
  await client.resolveAction(changed.action.id, { decision: "approve" });
  assert.match((await wait(changed.run.id)).output, /tool definition changed/i);
  assert.equal(fixture.state.writes.length, 1);

  fixture.state.schemaChanged = false;
  const lost = await pendingWrite();
  fixture.state.dropWrite = true;
  await client.resolveAction(lost.action.id, { decision: "approve" });
  const interrupted = await wait(lost.run.id);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.error, "tool_outcome_unknown");
  assert.equal(fixture.state.writes.length, 2, "The ambiguous MCP write must have only one submission");

  fixture.state.dropWrite = false;
  fixture.state.appendResult = { isError: true, content: [{ type: "text", text: "Write reported an error after submission." }] };
  const reported = await pendingWrite();
  await client.resolveAction(reported.action.id, { decision: "approve" });
  const reportedFailure = await wait(reported.run.id);
  assert.equal(reportedFailure.state, "interrupted");
  assert.equal(reportedFailure.error, "tool_outcome_unknown");
  assert.equal(fixture.state.writes.length, 3, "An explicit write failure must not trigger resubmission");
  assert.equal(fixture.state.deniedRequests, 0);
  assert(fixture.state.pages >= 8, "Agent Core should follow MCP pagination when validating tool schemas");
});

test("Agent Core MCP supports SSE and local stdio while restricting resource URIs and transport credentials", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-mcp-transports-"));
  const fixture = await mcpFixture(directory, { transport: "sse", withResource: true });
  const credential = "Bearer fixture-mcp";
  let foreignRequests = 0;
  const foreign = createServer((_req, res) => { foreignRequests++; res.writeHead(202).end(); });
  await new Promise((resolve) => foreign.listen(0, "127.0.0.1", resolve));
  fixture.state.otherOrigin = `http://127.0.0.1:${foreign.address().port}/wrong`;
  t.after(async () => {
    await Promise.all([foreign, fixture.server].map((server) => new Promise((resolve) => server.close(resolve))));
    await rm(directory, { recursive: true, force: true });
  });
  const workerToken = randomBytes(32).toString("hex");
  const worker = await spawnWorker(t, workerToken, { name: "fixture-mcp", url: "http://127.0.0.1:1/v1", key: "loopback-fixture" });
  const runtime = new WorkerRuntime(new URL(worker.address), workerToken);
  const signal = () => AbortSignal.timeout(13_000);
  const url = `http://127.0.0.1:${fixture.server.address().port}`;
  const sse = { name: "sse-notes", transport: "sse", url: `${url}/sse`, authorization: credential };
  const [tool] = await runtime.discoverMcp(sse, ["read"], signal());
  assert.equal((await runtime.invokeMcp(sse, tool, {}, signal())).content, "Notes from MCP.");
  assert.equal(tool.readOnlyHint, false);
  fixture.state.readAnnotations = { readOnlyHint: true };
  let resolutions = 0;
  const grant = { botId: "bot", userId: "owner" };
  const scope = { ...grant, appId: null, groupId: null, signal: signal(), runId: "fixture" };
  const plugins = await activatePlugins([{ id: "fixture", version: "1", provides: [agentServices.runtime],
    activate: host => host.provide(agentServices.runtime, runtime) },
    mcpPlugin([{ ...sse, authorization: undefined, readOnly: true,
      credential: { id: "reader", resolve: async () => { resolutions++; return credential; } }, tools: [
      { name: "read", effect: "read", grants: [grant] },
      { name: "append", effect: "write", grants: [grant] },
    ] }], 14000)]);
  t.after(() => plugins.close());
  const provider = plugins.collect(toolServices.scoped)[0].value;
  const offers = provider.definitions(scope);
  assert.ok(resolutions > 0, "SSE discovery resolves the credential on the host");
  const initial = resolutions;
  assert.deepEqual(offers.map(o => o.definition.name), ["mcp_sse_notes_read"]);
  assert.equal((await provider.execute(offers[0], {}, scope)).content, "Notes from MCP.");
  assert.ok(resolutions > initial, "a read resolves fresh credentials");
  const forged = { ...offers[0], definition: { ...offers[0].definition, name: "mcp_sse_notes_append" } };
  await assert.rejects(provider.execute(forged, { text: "blocked" }, scope), /no longer authorized/);
  assert.deepEqual(fixture.state.writes, []);
  fixture.state.readAnnotations = undefined;
  await assert.rejects(provider.execute(offers[0], {}, scope), /definition changed/);
  assert.equal(fixture.state.reads, 2);
  fixture.state.metadata = "first";
  const [annotated] = await runtime.discoverMcp(sse, ["read"], signal());
  fixture.state.metadata = "second";
  assert.equal((await runtime.invokeMcp(sse, annotated, {}, signal())).status, "changed");
  const [resource] = await runtime.discoverMcpResources(sse, [bulletinUri], signal());
  assert.equal((await runtime.readMcpResource(sse, resource, signal())).content, "Notes from MCP.");
  fixture.state.wrongResource = true;
  assert.deepEqual(await runtime.readMcpResource(sse, resource, signal()), { status: "unavailable", content: "" });
  assert.equal(fixture.state.deniedRequests, 0);
  await assert.rejects(runtime.discoverMcp({ ...sse, url: `${url}/cross-origin` }, ["read"], signal()));
  assert.equal(foreignRequests, 0);

  const script = join(directory, "local.mjs");
  await writeFile(script, `import { createInterface } from "node:readline";
const uri = ${JSON.stringify(bulletinUri)};
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.id === undefined) continue;
  const result = {
    initialize: { protocolVersion: req.params?.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {}, resources: {} } },
    "tools/list": { tools: [{ name: "status", inputSchema: { type: "object" } }] },
    "tools/call": { content: [{ type: "text", text: [process.argv[2], process.env.MCP_FIXTURE_CODE, Object.hasOwn(process.env, "HYPERBOT_MODEL_KEY")].join("|") }] },
    "resources/list": { resources: [{ name: "notes", uri }] },
    "resources/read": { contents: [{ uri, text: "Read from a local process." }] },
  }[req.method];
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
}
`);
  const stdio = { name: "local", transport: "stdio", command: process.execPath, args: [script, "one argument"],
    cwd: directory, env: { MCP_FIXTURE_CODE: "explicit" } };
  const [localTool] = await runtime.discoverMcp(stdio, ["status"], signal());
  assert.equal((await runtime.invokeMcp(stdio, localTool, {}, signal())).content, "one argument|explicit|false");
  const [localResource] = await runtime.discoverMcpResources(stdio, [bulletinUri], signal());
  assert.equal((await runtime.readMcpResource(stdio, localResource, signal())).content, "Read from a local process.");
  await assert.rejects(runtime.discoverMcp({ ...stdio, command: "node" }, ["status"], signal()));
});

test("read-only MCP requires local read classification plus an explicit server hint", async t => {
  const grant = { userId: "owner", botId: "bot" };
  const scope = { ...grant, appId: null, groupId: null };
  const names = ["missing", "no", "ok", "write", "default"];
  let calls = 0;
  const plugins = await activatePlugins([{ id: "runtime", version: "1", provides: [agentServices.runtime],
    activate: host => host.provide(agentServices.runtime, {
      async discoverMcp() {
        return names.map(name => ({ name, parameters: { type: "object" }, description: "fixture", revision: "v1",
          ...(name === "missing" ? {} : { readOnlyHint: name !== "no" }) }));
      },
      async invokeMcp() { calls++; return { status: "completed", content: "ok" }; },
    }) },
    mcpPlugin([{ name: "restricted", url: "https://example.test/mcp", readOnly: true,
      tools: names.map(name => ({ name, grants: [grant],
        effect: name === "default" ? undefined : name === "write" ? "write" : "read" })) }])]);
  t.after(() => plugins.close());
  const provider = plugins.collect(toolServices.scoped)[0].value;
  const offers = provider.definitions(scope);
  assert.deepEqual(offers.map(o => o.definition.name), ["mcp_restricted_ok"]);
  for (const name of ["missing", "no", "write", "default"]) {
    const forged = { ...offers[0], definition: { ...offers[0].definition, name: "mcp_restricted_" + name } };
    await assert.rejects(provider.execute(forged, {}, scope), /no longer authorized/);
  }
  assert.equal(calls, 0);
});
