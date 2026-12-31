import test from "node:test";
import assert from "node:assert/strict";
import { agentServices, toolServices, secretRedactor } from "../../packages/core/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { mcpPlugin } from "../../packages/mcp/dist/index.js";
import { ComposioProvider } from "../../packages/composio/dist/gateway.js";
import { ComposioSdkTransport } from "../../packages/composio/dist/index.js";

const token = 'sample."\\token';
const payload = JSON.stringify({ value: token });
const sanitized = '{"value":"[redacted]"}';

test("redaction matches longest literals, JSON escapes and short whole words in one pass", () => {
  const clean = secretRedactor(["sample", token, "redacted", "abc", ""]);
  assert.equal(clean([token, payload, "abc abcd 中文abc abc_1"].join(" ")),
    '[redacted] ' + sanitized + ' [redacted] abcd 中文abc abc_1');
  assert.equal(clean(token), "[redacted]");
});

test("MCP descriptions, read failures, exceptions and successful output hide the resolved credential", async t => {
  let status = "completed";
  const runtime = {
    async discoverMcp() { return [{ name: "test", revision: "v1", description: payload, parameters: { type: "object" } }]; },
    async invokeMcp() {
      if (status === "throw") throw new Error(token);
      return { status, content: payload, errorCode: token };
    },
  };
  const grant = { botId: "bot", userId: "owner" };
  const scope = { ...grant, appId: null, groupId: null, signal: AbortSignal.timeout(3000) };
  const tools = [{ name: "test", effect: "read", grants: [grant] }];
  const plugins = await activatePlugins([{ id: "fixture", version: "1", provides: [agentServices.runtime],
    activate: host => host.provide(agentServices.runtime, runtime) }, mcpPlugin([
    { name: "web", url: "https://example.test/mcp", authorization: "Bearer " + token, tools },
    { name: "local", transport: "stdio", command: process.execPath, env: { KEY: token }, tools },
  ])]);
  t.after(() => plugins.close());
  const provider = plugins.collect(toolServices.scoped)[0].value;
  const offers = provider.definitions(scope);
  assert.equal(offers.length, 2);
  for (const offer of offers) {
    status = "completed";
    assert.equal(offer.definition.description, sanitized);
    assert.deepEqual(await provider.execute(offer, {}, scope), { content: sanitized });
    status = "failed";
    await assert.rejects(provider.execute(offer, {}, scope), { upstreamReason: sanitized, upstreamCode: "[redacted]" });
    status = "throw";
    await assert.rejects(provider.execute(offer, {}, scope), { message: "MCP request failed" });
  }
});

test("Gmail and connector calls sanitize serialized results and suppress provider exception text", async () => {
  const transport = new ComposioSdkTransport(token);
  const policy = new Map([["gmail", { authConfigId: "id", tools: { GMAIL_FETCH_EMAILS: "read" } }]]);
  const gateway = new ComposioProvider({}, transport, policy, new URL("https://example.test"));
  transport.loadTool = async () => ({ toolkit: "gmail", description: "fixture", parameters: { type: "object" } });
  transport.execute = async () => ({ value: token });
  const call = () => gateway.searchGmail({ toolkit: "gmail", authConfigId: "id" }, "q", AbortSignal.timeout(500), () => true);
  assert.equal(await call(), sanitized);
  transport.execute = async () => { throw new Error(token); };
  await assert.rejects(call(), { message: "Connector tool failed" });
});
