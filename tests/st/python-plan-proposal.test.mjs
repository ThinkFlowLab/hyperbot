import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

test("a saved Agent Core planning reply proposes independent work without starting it", { timeout: 60_000 }, async t => {
  const database = join(await testDirectory(t, "plan-proposal-"), "state.sqlite");
  const tokens = { api: randomUUID() };
  const fixture = await startFakeModel(t, (body, response) => {
    assert.match(body.messages.findLast(m => m.role === "user").content, /Check two sources/);
    const content = JSON.stringify([
      { id: "one", content: "Check source one", depends_on: [] },
      { id: "two", content: "Check source two", depends_on: [] },
      { id: "verify", content: "Verify both sources", depends_on: ["one", "two"] },
    ]);
    modelReply(response, body, { role: "assistant", content }, { id: randomUUID(), model: "planner" });
  });
  const stack = await launchStack(t, { database, tokens, model: { name: "planner", url: fixture.url } });
  const bot = await stack.client.createBot("Planner", "Only return a plan.", { enabledTools: [] });
  const { stdout } = await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
    ["-c", `
import asyncio, json, os, sys
from hyperbot import Client
from hyperbot.plans import plan_request, read_proposal, select_tasks

async def check():
    url, bot = sys.argv[1:]
    objective = "Check two sources"
    async with Client(url, os.environ["TEST_TOKEN"]) as api:
        run = await api.create_run(bot, plan_request(objective), "plan-only")
        while (await api.get_run(run["id"]))["state"] in ("queued", "running"):
            await asyncio.sleep(0.2)
        proposal = await read_proposal(api, bot, run["id"], objective)
        assert proposal.get_task("verify").depends_on == ["one", "two"]
        print(json.dumps([step.id for step in select_tasks(proposal).ready]))

asyncio.run(check())
`, stack.server.address, bot.id],
    { timeout: 36_000, env: { ...process.env, TEST_TOKEN: tokens.api, PYTHONPATH: resolve("packages/python-sdk") } });
  assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)), ["one", "two"]);
  assert.equal(fixture.requests.length, 1);
});
