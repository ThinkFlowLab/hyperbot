import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { testDirectory, launchStack } from "../support/process.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("Agent Core discovers authorized app tools and retains write approval and result paging", { timeout: 40_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-search-tools-");
  const name = "workspace_export_report";
  const requests = [];
  let previousResult;
  const { url } = await startFakeModel(t, (body, response) => {
    const tools = body.tools?.map(tool => tool.function.name) ?? [];
    const replies = body.messages.filter(message => message.role === "tool");
    const call = (name, parameters) => ({ role: "assistant", content: null, tool_calls: [{
      id: `tool-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(parameters) },
    }] });
    requests.push({ tools, replies });
    let message;
    if (previousResult) {
      message = !replies.length ? call("read_tool_result", { result_id: previousResult, offset: 0, find: "Batch" })
        : { role: "assistant", content: "Checked result access." };
    } else if (!replies.length) message = call("tool_search", { query: name, limit: 1 });
    else if (replies.length === 1) message = call(name, {});
    else if (replies.length === 2) {
      const content = replies.at(-1).content;
      if (content.startsWith("{")) {
        const { result_id, next_offset } = JSON.parse(content);
        message = call("read_tool_result", { result_id, offset: next_offset });
      } else message = { role: "assistant", content: "Could not page the result." };
    } else if (replies.length === 3) {
      const { result_id, next_offset } = JSON.parse(replies.at(-1).content);
      message = call("read_tool_result", { result_id, offset: next_offset, find: "Batch [7]" });
    } else {
      const found = replies.at(-2).content.includes("continuation sentinel")
        && replies.at(-1).content.includes("batch [7] delivered");
      message = { role: "assistant", content: found ? "Read the rest of the result." : "Missing continuation." };
    }
    modelReply(response, body, message, { id: `discovery-${requests.length}`, model: "test-model" });
  });
  const extension = join(directory, "tools.mjs");
  await writeFile(extension, `
    import { toolServices } from ${JSON.stringify(new URL("../../packages/core/dist/index.js", import.meta.url).href)};
    const target = "workspace_export_report";
    export default { apiVersion: 1, id: "test-tools", version: "1", plugins: [{
      id: "test-app", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions() {
            const names = [...Array.from({ length: 50 }, (_, i) => "workspace_read_field_" + i), target];
            return names.map(name => ({ binding: name, definition: { name, version: "1", description: name,
              discovery: "deferred", effect: name === target ? "write" : "read", parameters: { type: "object", properties: {}, additionalProperties: false },
            }}));
          },
          async execute() { return { content: "x".repeat(3100) + "continuation sentinel" + "x".repeat(47_000) + "batch [7] delivered" }; },
        });
      },
    }] };
  `);
  const profile = await writeProfile(directory, [extension]);
  const { client, worker, server: host } = await launchStack(t, {
    model: { name: "test-model", url, key: "loopback-fixture" }, database: join(directory, "test.sqlite"), profile,
    tokens: { api: "tool-discovery-test-api-local", worker: "tool-discovery-test-worker" },
  });
  const bot = await client.createBot("Workspace Helper", "Use the authorized tool to fulfill the request.");
  const run = await client.createRun(bot.id, "Export the workspace report and check its output.", "export-report");
  let approval;
  let state;
  for (let i = 0; i < 90; i++) {
    [approval] = await client.listActions(run.id);
    state = await client.getRun(run.id);
    if (approval || ["failed", "succeeded"].includes(state.state)) break;
    await sleep(100);
  }
  if (!approval) assert.fail(JSON.stringify({ state, requests }) + worker.diagnostics() + host.diagnostics());
  assert.equal(approval?.toolName, name, worker.diagnostics() + JSON.stringify(requests.map(request => request.tools)));
  assert(requests[0].tools.includes("tool_search"));
  assert(!requests[0].tools.includes(name));
  assert(requests[1].tools.includes(name));
  assert(!requests[1].tools.includes("workspace_read_field_0"));
  const beforeApproval = [];
  for await (const event of client.executionEvents(run.id, 0, AbortSignal.timeout(5_000))) {
    beforeApproval.push(event);
    if (event.type === "run.state_changed" && event.state === "waiting_user") break;
  }
  assert.equal(beforeApproval.at(-1)?.state, "waiting_user");
  assert(beforeApproval.some(({ type }) => type === "model.call_started"));
  assert(beforeApproval.some(({ type, usage }) => type === "model.usage_reported" && usage.status === "unknown"));
  const pending = beforeApproval.find(({ type, name: toolName }) => type === "tool.state_changed" && toolName === name);
  assert.equal(pending.status, "pending");
  await client.resolveAction(approval.id, { decision: "approve" });
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(result.output, "Read the rest of the result.", worker.diagnostics());
  assert.equal(requests.length, 5);
  const receipts = requests.at(-1).replies.slice(1).map(reply => JSON.parse(reply.content));
  assert.equal(new Set(receipts.map(page => page.result_id)).size, 1);
  assert.equal(receipts.at(-1).next_offset, null);
  assert(requests[2].tools.includes(name), "the discovered tool should survive a host-tool resume");
  assert(!requests[2].tools.includes("workspace_read_field_0"));
  assert.equal((await Array.fromAsync(client.events(run.id))).filter(({ type }) => type === "action.required").length, 1);
  const afterApproval = await Array.fromAsync(client.executionEvents(run.id, beforeApproval.at(-1).id, AbortSignal.timeout(5_000)));
  assert.deepEqual(afterApproval.filter(({ callId }) => callId === pending.callId).map(({ status }) => status),
    ["ready", "executing", "complete"]);
  assert.equal(afterApproval.at(-1)?.state, "succeeded");
  assert.deepEqual(await Array.fromAsync(client.executionEvents(run.id)), [...beforeApproval, ...afterApproval]);
  assert(!JSON.stringify(afterApproval).includes("continuation sentinel"), "execution metadata must exclude tool output");
  previousResult = receipts[0].result_id;
  const other = await client.createRun(bot.id, "Check a previous result.", "check-previous-result");
  const checked = await client.waitForRun(other.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(checked.output, "Checked result access.");
  assert.match(requests.at(-1).replies.at(-1).content, /tool_result_unavailable/);
  assert.doesNotMatch(requests.at(-1).replies.at(-1).content, /delivered/);
});

test("one Agent Core search selects MCP, app and local schemas in a mixed catalog", { timeout: 40_000 }, async t => {
  const directory = await testDirectory(t, "hyperbot-mixed-tools-");
  const connectors = ["GITHUB_LIST_ISSUES", "GMAIL_READ", ...Array.from({ length: 7 }, (_, i) => "mcp_board_read_" + i)];
  const selected = [connectors[0], connectors[2], "local_report"];
  const eager = "mcp_board_status";
  const { url, requests } = await startFakeModel(t, (body, response) => {
    const search = body.tools?.some(tool => tool.function.name === "tool_search");
    const message = search && requests.length === 1 ? {
      role: "assistant", content: null, tool_calls: [{
        id: "mixed", type: "function", function: {
          name: "tool_search", arguments: JSON.stringify({ query: "select:" + selected.join(","), limit: 3 }),
        },
      }],
    } : { role: "assistant", content: "Done." };
    modelReply(response, body, message, { id: "mixed-" + requests.length, model: "test-model" });
  });
  const extension = join(directory, "mixed.mjs");
  const tools = [...connectors, eager, "local_report"].map(name => ({
    binding: name, definition: {
      name, version: "1", description: name, effect: "read", parameters: { type: "object", properties: {} },
      discovery: name === eager ? "eager" : name === "local_report" ? "deferred" : "auto",
    },
  }));
  await writeFile(extension, `
    import { toolServices } from ${JSON.stringify(new URL("../../packages/core/dist/index.js", import.meta.url).href)};
    export default { apiVersion: 1, id: "mixed", version: "1", plugins: [{
      id: "mixed-tools", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions() { return ${JSON.stringify(tools)}; },
          async execute() { throw new Error("Only discovery was requested"); },
        });
      },
    }] };
  `);
  const { client } = await launchStack(t, {
    model: { name: "test-model", url, key: "loopback-fixture" }, database: join(directory, "mixed.sqlite"),
    profile: await writeProfile(directory, [extension]),
  });
  const bot = await client.createBot("Coordinator", "Check tool availability.");
  const run = await client.createRun(bot.id, "Find the three tools.", "mixed-selection");
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Done.");
  const offered = body => body.tools.map(tool => tool.function.name)
    .filter(name => tools.some(tool => tool.binding === name)).sort();
  assert.deepEqual(requests.map(offered), [[eager], [eager, ...selected].sort()]);
});

test("only model tool calls select apps even when the prompt contains an exact tool name", { timeout: 40_000 }, async t => {
  const directory = await testDirectory(t, "hyperbot-tool-menu-");
  const extension = join(directory, "apps.mjs");
  const actions = ["inbox", "calendar"].flatMap(app =>
    ["find_" + app + "_tools", "read_" + app + "_tool", "use_" + app + "_tool"]);
  await writeFile(extension, `
    import { toolServices } from ${JSON.stringify(new URL("../../packages/core/dist/index.js", import.meta.url).href)};
    export default { apiVersion: 1, id: "test-menu", version: "1", plugins: [{
      id: "test-menu-tools", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions() {
            return ${JSON.stringify(actions)}.map(name => ({ binding: name, definition: {
              name, version: "1", effect: name.startsWith("use_") ? "write" : "read",
              description: name, parameters: name.startsWith("find_")
                ? { type: "object", properties: {}, additionalProperties: false }
                : { type: "object", properties: { slug: { type: "string" }, arguments: { type: "object" } },
                    required: ["slug", "arguments"], additionalProperties: false },
            }}));
          },
          async execute({ binding }) { return { content: "Receipt from " + binding }; },
        });
      },
    }] };
  `);
  const { url, requests } = await startFakeModel(t, (body, response) => {
    const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
      id: "menu-call-" + requests.length, type: "function", function: { name, arguments: JSON.stringify(args) },
    }] });
    let message = { role: "assistant", content: "Done." };
    if ([2, 5].includes(requests.length)) message = call("tool_search", { query: "select:find_inbox_tools", limit: 1 });
    if ([3, 6].includes(requests.length)) message = call("read_inbox_tool", { slug: "INBOX_READ", arguments: {} });
    modelReply(response, body, message, { id: "menu-" + requests.length, model: "test-model" });
  });
  const { client } = await launchStack(t, {
    model: { name: "test-model", url, key: "loopback-fixture" }, database: join(directory, "menu.sqlite"),
    profile: await writeProfile(directory, [extension]),
  });
  const bot = await client.createBot("Reader", "Be brief.");
  for (const text of ["Say hello.", "Check @inbox via read_inbox_tool.", "Check inbox please.", "Do not use read_inbox_tool."]) {
    const conversation = await client.createConversation(bot.id);
    const run = await client.sendMessage(conversation.id, text, randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Done.");
  }
  assert.equal(requests.length, 8);
  const menus = requests.map(body => body.tools.map(tool => tool.function.name));
  const [plain, explicit, lookup, continued, prose, discovered, resumed, fresh] = menus;
  assert.deepEqual(explicit, plain);
  assert(plain.includes("tool_search") && plain.includes("get_utc_time"));
  assert(plain.includes("spawn_agent") && plain.includes("wait_agent"));
  assert(!plain.some(name => actions.includes(name) || name === "generate_pptx"));
  assert.deepEqual(lookup, [...plain, ...actions.slice(0, 3)]);
  assert.deepEqual(continued, lookup);
  const schema = name => requests[2].tools.find(t => t.function.name === name).function.parameters;
  const read = schema("read_inbox_tool");
  assert.deepEqual(read.required, ["slug", "arguments"]);
  assert.match(read.properties.arguments.description, /Use \{\}/);
  assert.deepEqual(schema("use_inbox_tool").properties.arguments, { type: "object" });
  assert.match(requests[3].messages.at(-1).content, /Receipt from read_inbox_tool/);
  assert.deepEqual(prose, plain);
  assert.deepEqual(discovered, lookup);
  assert.deepEqual(resumed, lookup);
  assert.match(requests[6].messages.at(-1).content, /Receipt from read_inbox_tool/);
  assert.deepEqual(fresh, plain);
});
