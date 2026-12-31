import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { modelReply, startFakeModel, startModelStream } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";

test("a Python goal recovers verified work and completes two more rounds after restart", { timeout: 100_000 }, async t => {
  const folder = await testDirectory(t, "goal-");
  const database = join(folder, "host.sqlite");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const model = "goal-fixture";
  const inputs = [];
  const fixture = await startFakeModel(t, (body, response) => {
    const input = body.messages.filter(m => m.role === "user").at(-1).content;
    inputs.push(input);
    const content = input.includes("Publish") ? "Final total 42" : input.includes("Check") ? "Verified 42" : "Draft 42";
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    const options = { id: randomUUID(), model, usage };
    if (body.stream) {
      const stream = startModelStream(response, options);
      stream.write({ content });
      stream.finish("stop", usage);
    } else {
      modelReply(response, body, { role: "assistant", content }, options);
    }
  });
  const launch = (python) => launchStack(t, { python, model: { name: model, url: fixture.url }, database, tokens });
  let stack = await launch(process.env.HYPERBOT_PREVIOUS_PYTHON);
  const bot = await stack.client.createBot("Reporter", "Calculate and report totals.");
  async function execute(mode) {
    const previous = mode === "start" ? process.env.HYPERBOT_PREVIOUS_PYTHON : undefined;
    const { stdout } = await promisify(execFile)(previous ?? process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
      ["tests/support/goal-rounds.py", stack.server.address, bot.id, join(folder, "client.sqlite"), mode],
      { timeout: 38_000, env: { ...process.env, TEST_TOKEN: tokens.api, PYTHONPATH: resolve("packages/python-sdk") } });
    return JSON.parse(stdout.trim().split("\n").at(-1));
  }
  const first = await execute("start");
  assert.equal(first.attempts, 1);
  assert.equal(first.remaining, "Review the total");
  assert.equal(first.tokens, 13);
  await stop(stack.server.child);
  await stop(stack.worker.child);
  stack = await launch();
  const result = await execute("recover");
  assert.equal(result.id, first.id);
  assert.equal(result.attempts, 3);
  assert.equal(result.tokens, 39);
  assert.equal(result.done, true);
  assert.equal((await stack.client.getRun(result.evidence)).output, "Final total 42");
  assert.equal(inputs.length, 3);
  assert.match(inputs[1], /Check the draft/);
  assert.match(inputs[2], /Publish the verified total/);
});
