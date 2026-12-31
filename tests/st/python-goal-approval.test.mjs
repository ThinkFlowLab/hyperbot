import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";

test("a lost goal response and replayed approval produce one verified file", { timeout: 110_000 }, async t => {
  const folder = await testDirectory(t, "goal-approval-");
  const database = join(folder, "host.sqlite");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const fixture = await startFakeModel(t, (body, response) => {
    const saved = body.messages.some(m => m.role === "tool" && m.content.includes("Artifact ID:"));
    const message = saved ? { role: "assistant", content: "Report saved." }
      : { role: "assistant", content: null, tool_calls: [{ id: "file", type: "function",
        function: { name: "save_text_artifact", arguments: JSON.stringify({
          name: "Report.md", text: "# Report\nReady.\n", format: "markdown",
        }) } }] };
    modelReply(response, body, message, { id: randomUUID(), model: "approval" });
  });
  const launch = () => launchStack(t, { model: { name: "approval", url: fixture.url }, database, tokens, profile: "application" });
  let stack = await launch();
  const bot = await stack.client.createBot("Writer", "Write files.", { enabledTools: ["save_text_artifact"] });
  async function execute(mode) {
    const { stdout } = await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
      ["tests/support/goal-approval.py", stack.server.address, bot.id, join(folder, "client.sqlite"), mode],
      { timeout: 36_000, env: { ...process.env, TEST_TOKEN: tokens.api, PYTHONPATH: resolve("packages/python-sdk") } });
    return JSON.parse(stdout.trim().split("\n").at(-1));
  }
  const runId = await execute("start");
  const [approval] = await stack.client.listActions(runId);
  assert.equal(approval.kind, "approval");
  assert.deepEqual(await stack.client.listArtifacts(runId), []);
  await stop(stack.server.child);
  await stop(stack.worker.child);
  stack = await launch();
  assert.equal(await execute("observe"), runId);
  assert.equal((await stack.client.listActions(runId))[0].id, approval.id);
  assert.deepEqual(await stack.client.listArtifacts(runId), []);
  const approve = () => stack.client.resolveAction(approval.id, { decision: "approve" });
  const resolved = await approve();
  assert.deepEqual(await approve(), resolved);
  const artifactId = await execute("verify");
  assert.deepEqual((await stack.client.listArtifacts(runId)).map(a => a.id), [artifactId]);
  assert.equal(fixture.requests.length, 2);
});
