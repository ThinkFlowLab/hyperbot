import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("specialist models resolve from the directory and retain attribution across a restart", { timeout: 60_000 }, async t => {
  const models = ["hyperbot-product-e2e", "worker-small"];
  const seen = [];
  const { client, boot } = await nativeProduct(t, body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.includes("private research") || context.current_request.includes("private review")) {
      seen.push(body.model);
      return answer("Checked");
    }
    if (!results.length) return call("a", "spawn_agent", { name: "one", task: "Read" });
    if (results.length === 1) return call("b", "wait_agent", { name: "one" });
    if (results.length === 2) return call("c", "fork_agent", { name: "two", role: "review", task: "Review" });
    if (results.length === 3) return call("d", "wait_agent", { name: "two" });
    return answer("Done");
  }, {
    models, apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" },
    async configure({ directory }) {
      const path = join(directory, "roles.mjs");
      const module = new URL("../../packages/subagents/dist/index.js", import.meta.url);
      await writeFile(path, `import { specialistModelsPlugin } from "${module.href}";
        export default { apiVersion: 1, id: "roles", version: "1",
          plugins: [specialistModelsPlugin({ specialist: "worker-small", review: "unlisted" })] };`);
      return { HYPERBOT_PROFILE: await writeProfile(directory, [path]) };
    },
  });
  const bot = await client.createBot("Coordinator", "Delegate.");
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Research and review", randomUUID());
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Done");
  assert.deepEqual(seen, ["worker-small", "hyperbot-product-e2e"]);
  models.pop();
  const { client: next } = await boot({ replaceWorker: true });
  const [child, review] = await next.listSubagents(run.id);
  assert.equal((await next.runContext(child.id)).model.id, "worker-small");
  const report = await next.runUsage(run.id, 0);
  assert.equal(report.byRun.length, 3);
  for (const id of [child.id, review.id]) assert.equal(report.byRun.find(b => b.runId === id).calls, 1);
  assert.equal(report.byRun.find(b => b.runId === run.id).calls, report.totals.calls - 2);
  for (const key of ["calls", "inputTokens", "outputTokens", "measuredCalls", "deniedCalls", "unknownCalls", "unreportedCalls"]) {
    assert.equal(report.byRun.reduce((sum, row) => sum + row[key], 0), report.totals[key], key);
  }
  assert.equal(report.tools.find(tool => tool.runId === run.id && tool.name === "wait_agent").requests, 2);
  const other = await next.runUsage(run.id, 1);
  assert.deepEqual(other.byRun, []);
  assert.deepEqual(other.tools, []);
  assert.equal(report.byModel.find(b => b.key === "worker-small").calls, 1);
  assert.equal(report.byModel.find(b => b.key === "hyperbot-product-e2e").calls, report.totals.calls - 1);
});
