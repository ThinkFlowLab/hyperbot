import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { randomUUID } from "node:crypto";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";

test("independent plan runs overlap and recover one missing acknowledgement before combining", { timeout: 100_000 }, async t => {
  const folder = await testDirectory(t, "plan-");
  const database = join(folder, "host.sqlite");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const model = "plan-fixture";
  const both = Promise.withResolvers();
  const steps = [];
  const timer = setTimeout(() => both.resolve(false), 45_000);
  t.after(() => clearTimeout(timer));
  const fixture = await startFakeModel(t, async (body, response) => {
    const raw = JSON.parse(body.messages.findLast(m => m.role === "user").content);
    const input = raw.current_request ? JSON.parse(raw.current_request) : raw;
    const { step, verified_inputs: inputs } = input;
    steps.push(step);
    if (step === "combine") {
      assert.deepEqual(inputs, { east: "17", west: "25" });
    } else {
      assert.deepEqual(inputs, {});
      if (steps.includes("east") && steps.includes("west")) both.resolve(true);
      assert.equal(await both.promise, true, "both requests must arrive before either model reply");
    }
    const content = step === "combine" ? String(Number(inputs.east) + Number(inputs.west))
      : step === "east" ? "East 17" : "West 25";
    modelReply(response, body, { role: "assistant", content }, { id: randomUUID(), model });
  });
  const launch = () => launchStack(t, { model: { name: model, url: fixture.url }, database, tokens });
  let stack = await launch();
  const bot = await stack.client.createBot("Reporter", "Report regional totals.");
  async function execute(mode) {
    const { stdout } = await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
      ["tests/support/plan-rounds.py", stack.server.address, bot.id, join(folder, "client.sqlite"), mode],
      { timeout: 36_000, env: { ...process.env, TEST_TOKEN: tokens.api, PYTHONPATH: [resolve("packages/python-sdk"), resolve("examples")].join(delimiter) } });
    return JSON.parse(stdout.trim().split("\n").at(-1));
  }
  const first = await execute("start");
  assert.equal(new Set(Object.values(first)).size, 2);
  const results = await Promise.all(Object.values(first).map(id => stack.client.waitForRun(id, undefined, t.signal)));
  assert.deepEqual(results.map(run => run.state), ["succeeded", "succeeded"]);
  await stop(stack.server.child);
  await stop(stack.worker.child);
  stack = await launch();
  const restored = await execute("recover");
  assert.equal(restored.east, first.east);
  assert.equal(restored.west, first.west);
  assert.equal((await stack.client.getRun(restored.combine)).output, "42");
  assert.deepEqual(steps.slice(0, 2).sort(), ["east", "west"]);
  assert.equal(steps[2], "combine");
  const file = join(folder, "SKILL.md");
  const document = await readFile(file, "utf8");
  assert.equal((await stat(file)).mode & 0o077, 0);
  for (const id of Object.values(restored)) assert(!document.includes(id));
  assert(!document.includes("Sum the two regions"));
  const runtime = new WorkerRuntime(new URL(stack.worker.address), tokens.worker);
  const skill = await runtime.loadSkill("region-totals", document, AbortSignal.timeout(8_000));
  assert.match(skill.content, /Add the totals/);
  assert.match(skill.content, /"depends_on": \["east", "west"\]/);
  assert.equal(fixture.requests.length, 3);
});
