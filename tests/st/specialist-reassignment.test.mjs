import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { answer, modelTurn } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";

test("a failed specialist is replaced once without rerunning a successful sibling", { timeout: 55_000 }, async t => {
  const database = join(await testDirectory(t, "specialist-retry-"), "state.sqlite");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const assignments = [];
  const missing = "Read the unit price.";
  const fixture = await startFakeModel(t, (body, res) => {
    const { context: { current_request: input }, call, results } = modelTurn(body);
    const reply = message => modelReply(res, body, message, { id: randomUUID(), model: "fixture" });
    if (input.includes("private research") || input.includes("private review")) {
      assert(!body.tools?.some(tool => ["spawn_agent", "fork_agent", "save_text_artifact"].includes(tool.function.name)));
      assignments.push(input.split("\n").at(-1));
      if (input.endsWith("Read the quantity.")) return reply(answer("Quantity 6"));
      assert(input.endsWith(missing));
      if (input.includes("private research")) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "invalid_request_error", message: "fixture call failed" },
        }));
        return;
      }
      return reply(answer("Price 7"));
    }
    const start = (id, name, task, role = "research") => reply(call(id, "spawn_agent", { name, task, role }));
    const wait = name => reply(call("wait-" + name, "wait_agent", { name }));
    switch (results.length) {
      case 0: return start("quantity", "quantity", "Read the quantity.");
      case 1: return wait("quantity");
      case 2:
        assert.match(results[1].content, /Quantity 6/);
        return start("price", "price", missing);
      case 3: return wait("price");
      case 4:
        assert.match(results[3].content, /"state":\s*"failed"/);
        return start("collision", "price", missing);
      case 5:
        assert.match(results[4].content, /Name already in use/);
        return start("replacement", "crosscheck", missing, "review");
      case 6: return wait("crosscheck");
      default:
        assert.match(results[6].content, /Price 7/);
        return reply(answer("Total 42"));
    }
  });
  const launch = () => launchStack(t, { database, tokens, model: { url: fixture.url, name: "fixture" },
    profile: "application", env: { server: { HYPERBOT_MAX_ACTIVE_RUNS: "1" } } });
  const { client, server, worker } = await launch();
  const bot = await client.createBot("Estimator", "Reassign only a failed read.", { enabledTools: ["save_text_artifact"] });
  const chat = await client.createConversation(bot.id);
  const key = randomUUID();
  const run = await client.sendMessage(chat.id, "Calculate a total", key);
  const final = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(final.output, "Total 42", final.error);
  assert.deepEqual(assignments, ["Read the quantity.", missing, missing]);
  const children = await client.listSubagents(run.id);
  assert.deepEqual(children.map(c => [c.name, c.role, c.state]), [
    ["quantity", "research", "succeeded"], ["price", "research", "failed"], ["crosscheck", "review", "succeeded"],
  ]);
  assert.equal(children[1].output, null);
  const before = fixture.requests.length;
  await stop(server.child);
  await stop(worker.child);
  const { client: next } = await launch();
  assert.equal((await next.sendMessage(chat.id, run.input, key)).id, run.id);
  assert.deepEqual(await next.listSubagents(run.id), children);
  const report = await next.runUsage(run.id);
  assert.deepEqual(new Set(report.byRun.map(row => row.runId)), new Set([run.id, ...children.map(c => c.id)]));
  const messages = (await next.conversationChat(chat.id)).messages;
  assert.equal(messages.filter(m => m.text === "Total 42").length, 1);
  assert.equal(fixture.requests.length, before);
});
