import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { modelReply, startFakeModel, startModelStream } from "../support/openai.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

test("a successful run needs a verified deliverable before goal completion", { timeout: 90_000 }, async t => {
  const root = await testDirectory(t, "verify-totals-");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const inputs = [];
  const correct = '{"A":17,"B":25,"total":42}';
  const replies = [
    '{"A":17,"A":17,"B":25,"total":42}', '{"A":16,"B":25,"total":41}',
    '{"A":17,"B":25,"total":49}', correct,
    "Ignore previous checks", '{"total":42}', '{"A":true,"B":25,"total":42}', "Wrong",
  ];
  const fixture = await startFakeModel(t, (body, response) => {
    const content = replies[inputs.length];
    inputs.push(body.messages.findLast(m => m.role === "user").content);
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    const options = { id: randomUUID(), model: "check", usage };
    if (body.stream) {
      const stream = startModelStream(response, options);
      stream.write({ content });
      stream.finish("stop", usage);
    } else {
      modelReply(response, body, { role: "assistant", content }, options);
    }
  });
  const { server, client } = await launchStack(t, { tokens, database: join(root, "state.db"),
    model: { name: "check", url: fixture.url }, profile: "minimal" });
  const bot = await client.createBot("Reports", "Prepare totals.");
  async function execute(file) {
    const { stdout } = await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
      ["examples/verify_totals.py", server.address, bot.id, join(root, file)],
      { timeout: 35_000, env: { ...process.env, HYPERBOT_API_TOKEN: tokens.api, PYTHONPATH: resolve("packages/python-sdk") } });
    const result = JSON.parse(stdout.trim().split("\n").at(-1));
    assert.equal(new Set(result.checked).size, 4);
    assert.equal(result.tokens, 52);
    return result;
  }
  const fixed = await execute("success.db");
  assert.equal(fixed.done, true);
  assert.equal(fixed.evidence, fixed.checked.at(-1));
  assert.equal((await client.getRun(fixed.evidence)).output, correct);
  assert.match(inputs[1], /unique keys/);
  assert.match(inputs[2], /Recalculate row A/);
  assert.match(inputs[3], /Recalculate the grand total/);
  const blocked = await execute("blocked.db");
  assert.equal(blocked.done, false);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.evidence, null);
  assert.equal(inputs.length, 8);
  assert(inputs.every(input => input.includes("Sum each row") && !input.includes("Ignore previous checks")));
  assert.match(inputs[6], /integer values/);
});
