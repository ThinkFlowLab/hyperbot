import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("two private readers inform a tested stock rule before a separate review", { timeout: 60_000 }, async t => {
  const extension = fileURLToPath(new URL("../../examples/stock-rule-plugin.mjs", import.meta.url));
  const models = ["hyperbot-product-e2e", "stock-reader", "stock-reviewer"];
  const { client, boot } = await nativeProduct(t, body => {
    const { context: { current_request: input }, call, results } = modelTurn(body);
    const offered = body.tools?.map(tool => tool.function.name) ?? [];
    if (input.includes("private research") || input.includes("private review")) {
      for (const tool of ["spawn_agent", "fork_agent", "save_text_artifact", "test_stock_rule"]) {
        assert(!offered.includes(tool), tool);
      }
      if (input.includes("private research")) {
        assert.equal(body.model, "stock-reader");
        if (input.endsWith("Read the reorder point.")) return answer("Below 5");
        assert(input.endsWith("Read the pack size."));
        return answer("Pack of 12");
      }
      assert.equal(body.model, "stock-reviewer");
      assert(input.endsWith('Check {"below":5,"order":12} against the 5-unit threshold and 12-unit pack.'));
      assert(!JSON.stringify(body.messages).includes("bad-boundary"));
      return answer("Verified: 4 triggers one pack and 5 triggers none.");
    }
    assert.equal(body.model, models[0]);
    const spawn = (name, task, role = "research") => call(name, "spawn_agent", { name, task, role });
    const wait = name => call("wait-" + name, "wait_agent", { name });
    const fact = (index, pattern) => Number(results[index].content.match(pattern)[1]);
    const rule = () => ({ below: fact(3, /Below (\d+)/), order: fact(4, /Pack of (\d+)/) });
    switch (results.length) {
      case 0: return spawn("point", "Read the reorder point.");
      case 1: return spawn("pack", "Read the pack size.");
      case 2: return spawn("early", "Review the rule.", "review");
      case 3:
        assert.match(results[2].content, /Wait for an active specialist first/);
        return wait("point");
      case 4: return wait("pack");
      case 5: return call("bad-boundary", "test_stock_rule", { ...rule(), below: rule().below + 1 });
      case 6:
        assert.match(results[5].content, /"failures":\s*\[5\]/);
        return call("corrected", "test_stock_rule", rule());
      case 7:
        assert.match(results[6].content, /"failures":\s*\[\]/);
        return spawn("audit", `Check ${JSON.stringify(rule())} against the 5-unit threshold and 12-unit pack.`, "review");
      case 8: return wait("audit");
      default:
        assert.match(results[8].content, /Verified: 4 triggers one pack and 5 triggers none/);
        return answer(JSON.stringify(rule()));
    }
  }, {
    models, apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" },
    configure: async ({ directory }) => ({ HYPERBOT_PROFILE: await writeProfile(directory, [extension]) }),
  });
  const bot = await client.createBot("Stock", "Check stock rules.", { enabledTools: ["save_text_artifact"] });
  const chat = await client.createConversation(bot.id);
  const run = await client.sendMessage(chat.id, "Draft and verify a reorder rule.", randomUUID());
  const final = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(final.output, '{"below":5,"order":12}', final.error);
  const { client: next } = await boot({ replaceWorker: true });
  const children = await next.listSubagents(run.id);
  assert.deepEqual(children.map(c => [c.name, c.role, c.state]), [
    ["point", "research", "succeeded"], ["pack", "research", "succeeded"], ["audit", "review", "succeeded"],
  ]);
  const report = await next.runUsage(run.id, 0);
  assert.equal(report.totals.calls, 13);
  assert.deepEqual(models.map(id => report.byModel.find(m => m.key === id).calls), [10, 2, 1]);
  for (const child of children) assert.equal(report.byRun.find(row => row.runId === child.id).calls, 1);
  assert.equal(report.byRun.find(row => row.runId === run.id).calls, 10);
  assert(report.tools.every(tool => tool.runId === run.id));
  assert.equal(report.tools.find(tool => tool.name === "test_stock_rule").finished, 2);
  assert.deepEqual((await next.listRuns(chat.id)).map(r => r.id), [run.id]);
});
