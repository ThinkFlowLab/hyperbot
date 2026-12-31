import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { agentServices, toolServices, permissionSources } from "../../packages/core/dist/index.js";
import { mcpLifecycle, mcpPlugin } from "../../packages/mcp/dist/index.js";

test("MCP startup isolates errors and stalled servers, hot reload revokes old bindings", { timeout: 5000 }, async t => {
  const grant = { userId: "owner", botId: "bot" };
  const scope = { ...grant, appId: null, groupId: null, runId: "task", signal: AbortSignal.timeout(3000) };
  const tools = [{ name: "check", effect: "read", grants: [grant] }];
  const profile = name => ({ name, url: "https://example.test/" + name, tools });
  const slow = Promise.withResolvers(), late = Promise.withResolvers();
  const calls = [];
  let revision = "v1";
  const runtime = {
    async discoverMcp({ name }) {
      calls.push(name);
      if (name === "broken") throw new Error("sensitive provider message");
      if (name === "slow") await slow.promise;
      if (name === "late") await late.promise;
      return [{ name: "check", revision, parameters: { type: "object" }, description: "fixture" }];
    },
    async invokeMcp(server, tool) {
      return tool.revision === revision ? { status: "completed", content: server.name } : { status: "changed" };
    },
  };
  const good = profile("good");
  const plugins = await activatePlugins([{ id: "fixture", version: "1", provides: [agentServices.runtime],
    activate: host => host.provide(agentServices.runtime, runtime) },
    mcpPlugin([good, profile("broken"), profile("slow"), profile("late")], 15)]);
  t.after(() => plugins.close());
  const control = plugins.require(mcpLifecycle);
  const provider = plugins.collect(toolServices.scoped)[0].value;
  assert.deepEqual(["good", "broken", "slow", "other"].map(control.status), ["ready", "error", "connecting", "off"]);
  const inspect = plugins.collect(permissionSources)[0].value;
  assert.deepEqual(inspect(scope).map(rule => rule.server), ["good"]);
  assert.deepEqual(inspect({ ...scope, appId: "other" }), []);
  assert.deepEqual(inspect({ ...scope, userId: "other" }), []);
  const [original] = provider.definitions(scope);
  assert.deepEqual(provider.definitions({ ...scope, userId: "other" }), []);
  assert.equal((await provider.execute(original, {}, scope)).content, "good");
  await control.reconcile([structuredClone(good), profile("slow")]);
  assert.equal(calls.length, 4);
  slow.resolve();
  late.resolve();
  await setImmediate();
  assert.equal(control.status("slow"), "ready");
  assert.equal(control.status("late"), "off");
  assert.equal(provider.definitions(scope).length, 2);
  revision = "v2";
  await assert.rejects(provider.execute(original, {}, scope), /definition changed/);
  await control.reconcile([good], { refresh: ["good"] });
  await assert.rejects(provider.execute(original, {}, scope), /no longer authorized/);
  const [second] = provider.definitions(scope);
  const local = { name: "local", transport: "stdio", command: "/bin/fixture", tools };
  await control.reconcile([{ ...good, authorization: "Bearer rotated" }, local]);
  await assert.rejects(provider.execute(second, {}, scope), /no longer authorized/);
  assert.equal(control.status("local"), "needs-approval");
  assert.equal(calls.includes("local"), false);
  await control.reconcile([local], { approveStdio: ["local"] });
  assert.equal(control.status("local"), "ready");
  await control.reconcile([{ ...local, args: ["changed"] }]);
  assert.equal(control.status("local"), "needs-approval");
  assert.deepEqual(provider.definitions(scope), []);
  assert.deepEqual(inspect(scope), []);
  await plugins.close();
  await assert.rejects(control.reconcile([good]), /closed/);
});
