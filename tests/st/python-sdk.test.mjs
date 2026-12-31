import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, stop, testDirectory } from "../support/process.mjs";

test("Python observes the same Agent Core question after a cold restart", { timeout: 50_000 }, async t => {
  const database = join(await testDirectory(t, "python-client-"), "state.sqlite");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  const fixture = await startFakeModel(t, (body, response) => {
    const answered = body.messages.some(m => m.role === "tool" && m.content.includes("Plain text"));
    const message = answered ? { role: "assistant", content: "Format confirmed." }
      : { role: "assistant", content: null, tool_calls: [{ id: "format", type: "function",
        function: { name: "ask_user", arguments: JSON.stringify({ question: "Which format?" }) } }] };
    modelReply(response, body, message, { id: randomUUID(), model: "python-client" });
  });
  const launch = () => launchStack(t, { model: { name: "python-client", url: fixture.url }, database, tokens });
  let stack = await launch();
  const bot = await stack.client.createBot("Editor", "Ask for the format.", { enabledTools: ["ask_user"] });
  async function observe(cursor) {
    const { stdout } = await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
      ["-c", `
import asyncio, json, os, sys
from contextlib import aclosing
from hyperbot import Client

async def observe():
    url, bot, cursor = sys.argv[1:]
    async with Client(url, os.environ["TEST_TOKEN"]) as client:
        run = await client.create_run(bot, "Prepare a report", "report-once")
        events = []
        async with aclosing(client.events(run["id"], int(cursor))) as stream:
            async for event in stream:
                events.append(event)
                if event["type"] == "action.required":
                    break
        print(json.dumps([run["id"], events]))

asyncio.run(observe())
`, stack.server.address, bot.id, String(cursor)],
      { timeout: 16_000, env: { ...process.env, TEST_TOKEN: tokens.api, PYTHONPATH: resolve("packages/python-sdk") } });
    return JSON.parse(stdout);
  }
  const [id, before] = await observe(0);
  const question = before.at(-1);
  assert.equal(question.type, "action.required");
  await stop(stack.server.child);
  await stop(stack.worker.child);
  stack = await launch();
  await stack.client.resolveAction(question.actionId, { decision: "answer", text: "Plain text" });
  const [restored, after] = await observe(question.id);
  assert.equal(restored, id);
  assert.equal((await stack.client.getRun(id)).output, "Format confirmed.");
  assert.deepEqual([...before, ...after], await Array.fromAsync(stack.client.events(id)));
  assert.equal(fixture.requests.length, 2);
});
