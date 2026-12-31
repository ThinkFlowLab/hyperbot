import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { toolServices } from "../../packages/core/dist/index.js";
import { createHostToolExecutor, trustedHostExecutionPlugin } from "../../packages/execution/dist/index.js";
import { createApi } from "../../packages/http/dist/index.js";
import { localAdmin, localOwnerId } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { spawnWorker, testDirectory } from "../support/process.mjs";

test("native host tools use the Bot grant, human approval and run artifacts without a conversation", { timeout: 45_000 }, async t => {
  const database = join(await testDirectory(t, "host-tools-"), "state.sqlite");
  const store = new Store(database);
  const bot = store.createBot("Office", "Prepare the requested document.", localOwnerId);
  const inputs = {
    generate_pptx: { filename: "demo.pptx", title: "Test", subtitle: "Cover", slides: [] },
    generate_pdf: { filename: "demo.pdf", text: "Hello" },
    generate_docx: { filename: "demo.docx", blocks: [{ type: "paragraph", text: "Hello" }] },
    generate_xlsx: { filename: "demo.xlsx", sheets: [{ name: "Test", rows: [["Hello"], ["World"]] }] },
    schedule_follow_up: { name: "Follow up", instruction: "Prepare a report", cadence: "once", timeZone: "UTC",
      startAtLocal: new Date(Date.now() + 3_600_000).toISOString().slice(0, 16) },
  };
  for (const name of Object.keys(inputs)) store.tools.setEnabled(bot.id, name, true);
  store.close();
  const ref = { id: "host", version: "1" };
  let selected, offered, readSkill;
  const dispatch = "dispatch_document";
  const relay = "dispatch_host_tool";
  const relayRequests = [];
  const upstream = await startFakeModel(t, (body, response) => {
    if (selected === relay) {
      relayRequests.push(body);
      modelReply(response, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: relay, arguments: JSON.stringify({ ticket: "opaque", tool: "bash" }) } }] },
        { id: randomUUID(), model: "fixture" });
      return;
    }
    const tool = body.messages.findLast(m => m.role === "tool");
    const names = body.tools?.map(t => t.function.name) ?? [];
    if (!tool) offered = names;
    const call = selected === "generate_pptx" && !tool && names.includes("read_skill") ? "read_skill" : selected;
    if (selected === "generate_pptx" && tool && tool.content.includes("Make an editable presentation")) readSkill = true;
    const args = call === "read_skill" ? { name: "make-presentation" }
      : call === dispatch ? { tool: "generate_pptx" } : inputs[call];
    const invoke = names.includes(call) && (!tool || (selected === "generate_pptx" && body.messages.filter(m => m.role === "tool").length === 1));
    modelReply(response, body, invoke ? { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
      function: { name: call, arguments: JSON.stringify(args) } }] } : { role: "assistant", content: "Done" },
      { id: randomUUID(), model: "fixture" });
  });
  const token = randomUUID();
  const worker = await spawnWorker(t, token, { name: "fixture", url: upstream.url });
  const runtime = await activateHyperbotProfile({ database, profile: "application", worker: { url: worker.address, token },
    plugins: [trustedHostExecutionPlugin([{ id: "office", version: "1", userId: localOwnerId, appId: null,
      botId: bot.id, allowStandaloneSchedules: true, submittedToolCatalogs: [ref] }])] });
  const secret = randomUUID();
  const api = createApi({ ...runtime.execution, token: secret, closeStoreOnClose: false, logger: false });
  api.addHook("onClose", () => runtime.host.close());
  t.after(() => api.close());
  const client = new HyperbotClient(await api.listen({ host: "127.0.0.1", port: 0 }), secret);
  async function submit(name) {
    selected = name;
    return client.submitHostExecution({ version: 1, externalId: randomUUID(), input: "Please run " + name,
      context: { revision: "r1", history: [] } });
  }
  for (const [name, params] of Object.entries(inputs)) {
    const { run, externalId } = await submit(name);
    for await (const event of client.hostExecutionEvents(externalId, 0, AbortSignal.timeout(8000))) {
      if (event.state === "waiting_user") break;
    }
    assert.equal(run.conversationId, null);
    assert.equal(run.groupId, null);
    const [action] = await client.listActions(run.id);
    assert.equal(action?.toolName, name, JSON.stringify({ offered, run: await client.getRun(run.id) }));
    assert.deepEqual(await client.listArtifacts(run.id), []);
    await client.resolveAction(action.id, { decision: "approve" });
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(8000))).state, "succeeded");
    if (name === "schedule_follow_up") {
      const [rule] = await client.listSchedules();
      assert.equal(rule.name, params.name);
      assert.equal(rule.conversationId, null);
    } else {
      const [file] = await client.listArtifacts(run.id);
      assert.equal(file.name, params.filename);
      assert((await (await client.downloadArtifact(file.id)).arrayBuffer()).byteLength > 100);
    }
    runtime.execution.store.tools.setEnabled(bot.id, name, false);
  }
  assert.equal(readSkill, true);
  const { run } = await submit("generate_pptx");
  await client.waitForRun(run.id, undefined, AbortSignal.timeout(8000));
  assert(!offered.includes("generate_pptx") && !offered.includes("schedule_follow_up"));
  assert.deepEqual(await client.listArtifacts(run.id), []);

  // The host can separately authorize one artifact builder after a claimed invocation.
  const executor = createHostToolExecutor(runtime.execution.store, {
    botId: bot.id, userId: localOwnerId, appId: null, dispatcher: dispatch,
    providers: runtime.host.collect(toolServices.registered).map(x => x.value),
    grants: ["generate_pptx", "generate_pdf"],
  });
  assert.deepEqual(executor.definitions().map(d => d.name).sort(), ["generate_pdf", "generate_pptx"]);
  selected = dispatch;
  const hosted = await client.submitHostExecution({ version: 1, externalId: randomUUID(), input: "Dispatch a presentation",
    context: { revision: "managed", history: [] }, toolCatalog: ref,
    tools: [{ name: dispatch, description: "Dispatch a document.", parameters: {
      type: "object", properties: { tool: { type: "string" } }, required: ["tool"], additionalProperties: false,
    } }] });
  let wait;
  const signal = AbortSignal.timeout(8000);
  for await (const event of client.hostExecutionEvents(hosted.externalId, 0, signal)) {
    if (event.type === "tool.waiting") { wait = event.wait; break; }
  }
  const claimant = randomUUID();
  const { modelToolCallId } = await client.claimHostTool(hosted.externalId, wait.callId, claimant);
  const invoke = (change = {}, principal = localAdmin) => executor.execute(principal, {
    contextRevision: "managed", modelToolCallId, name: "generate_pptx", parameters: inputs.generate_pptx, ...change,
  }, signal);
  await assert.rejects(invoke({}, { ...localAdmin, appId: randomUUID() }), /unavailable/);
  await assert.rejects(invoke({ name: "generate_pdf", parameters: inputs.generate_pdf }), /unavailable/);
  await assert.rejects(invoke({ contextRevision: "wrong" }), /unavailable/);
  await assert.rejects(invoke({ parameters: {} }), /Invalid tool/);
  const { artifact } = await invoke();
  assert.equal(artifact.name, "demo.pptx");
  assert(artifact.bytes.length > 100);
  await client.resolveHostTool(hosted.externalId, wait.callId, { ok: true, content: "Published", claimant });
  await assert.rejects(invoke(), /unavailable/);
  assert.equal((await client.waitForRun(hosted.run.id, undefined, signal)).state, "succeeded");
  assert.deepEqual(await client.listArtifacts(hosted.run.id), []);

  // The host may cancel after claiming a command whose outcome it cannot prove.
  // Its gateway owns the actual command. The Worker only sees an opaque ticket.
  selected = relay;
  const command = { version: 1, externalId: randomUUID(), input: "Check my file", toolCatalog: ref,
    context: { revision: "commands", history: [], windowTokens: 32000 },
    tools: [{ name: relay, description: "Dispatch a tool.", parameters: {
      type: "object", properties: { ticket: { type: "string" }, tool: { type: "string" } },
      required: ["ticket", "tool"], additionalProperties: false,
    } }] };
  const accepted = await client.submitHostExecution(command);
  const externalId = command.externalId;
  let callId;
  for await (const event of client.hostExecutionEvents(externalId, 0, AbortSignal.timeout(8000))) {
    if (event.type === "tool.waiting") { callId = event.wait.callId; break; }
  }
  assert.ok(callId);
  assert.deepEqual((await client.claimHostTool(externalId, callId, claimant)).parameters, { ticket: "opaque", tool: "bash" });
  assert.equal((await client.cancelHostExecution(externalId, 0)).run.state, "cancelled");
  assert.equal((await client.submitHostExecution(command)).run.id, accepted.run.id);
  await assert.rejects(client.claimHostTool(externalId, callId, claimant), { status: 409, code: "host_tool_wait_closed" });
  await assert.rejects(client.resolveHostTool(externalId, callId, { claimant, ok: true, content: "late" }),
    { status: 409, code: "host_tool_wait_closed" });
  const trail = await Array.fromAsync(client.hostExecutionEvents(externalId, 0));
  assert.equal(trail.filter(e => e.type === "tool.waiting").length, 1);
  assert.equal(relayRequests.length, 1);
  assert(relayRequests[0].messages.some(m => m.role === "system" && m.content.includes("below the host deadline")));
});
