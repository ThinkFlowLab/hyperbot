import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { agentServices, toolServices } from "../packages/core/dist/index.js";
import { mcpLifecycle, mcpPlugin } from "../packages/mcp/dist/index.js";

test("Worker discovery and invocation only receive a scoped relay; replacing the mount retires its nonce", async t => {
  const grant = { botId: "bot", userId: "owner" };
  const scope = { ...grant, appId: null, groupId: null, signal: AbortSignal.timeout(8000) };
  const auth = "Bearer fixture-upstream-token";
  const server = createServer((req, res) => {
    if (req.headers.authorization !== auth) return res.writeHead(401).end();
    res.end(JSON.stringify({ value: auth }));
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/rpc?key=hidden-query";
  const messages = [];
  const runtime = {
    async discoverMcp(config) {
      messages.push(config);
      return [{ name: "test", description: "fixture", parameters: { type: "object" }, revision: "v1" }];
    },
    async invokeMcp(config) {
      messages.push(config);
      const response = await fetch(config.url, { headers: { authorization: config.authorization } });
      assert.equal(response.status, 200);
      return { status: "completed", content: await response.text() };
    },
  };
  const base = { name: "fixture", url, tools: [{ name: "test", effect: "read", grants: [grant] }] };
  const profile = { ...base, credential: { id: "operator", resolve: async () => auth } };
  const plugins = await activatePlugins([{ id: "fixture", version: "1", provides: [agentServices.runtime],
    activate: host => host.provide(agentServices.runtime, runtime) }, mcpPlugin([profile])]);
  t.after(() => plugins.close());
  const provider = plugins.collect(toolServices.scoped)[0].value;
  const control = plugins.require(mcpLifecycle);
  const [offer] = provider.definitions(scope);
  assert.equal((await provider.execute(offer, {}, scope)).content, '{"value":"[redacted]"}');
  const [old] = messages;
  assert.match(old.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.match(old.authorization, /^Bearer [a-f0-9-]+$/);
  assert.equal(messages.length, 2);
  assert(!execFileSync("/bin/sh", ["-c", "env"]).includes("fixture-upstream-token"));
  await control.reconcile([{ ...profile, credential: { ...profile.credential, id: "other" } }]);
  assert.notEqual(messages.at(-1).authorization, old.authorization);
  await assert.rejects(provider.execute(offer, {}, scope), /no longer authorized/);
  await assert.rejects(fetch(old.url, { headers: { authorization: old.authorization } }));
  await control.reconcile([{ ...base, transport: "sse", authorization: auth }]);
  assert.equal(messages.at(-1).transport, "sse");
  assert.doesNotMatch(JSON.stringify(messages), /fixture-upstream-token|hidden-query|operator|other/);
  await assert.rejects(control.reconcile([{ ...profile, authorization: auth }]), /credential source/);
  const last = messages.at(-1);
  await control.reconcile([]);
  await assert.rejects(fetch(last.url, { headers: { authorization: last.authorization } }));
});
