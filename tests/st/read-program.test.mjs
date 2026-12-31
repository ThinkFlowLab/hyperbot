import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("read programs use durable per-step grants and expose only the final result", { timeout: 45_000 }, async t => {
  const { client, boot } = await nativeProduct(t, body => {
    const { context, results, call } = modelTurn(body);
    const ok = context.current_request === "Allowed";
    if (results.length) {
      assert.equal(results.length, 1);
      assert.match(results[0].content, ok ? /^done$/ : /tool_read_failed/);
      assert.doesNotMatch(JSON.stringify(body.messages), /hidden-intermediate/);
      return answer("Checked");
    }
    const steps = ok ? [{ name: "lookup", args: {}, select: ["id"] }, { name: "detail", args: {}, bind: "id" }]
      : [{ name: context.current_request, args: {} }];
    return call("batch", "run_read_program", { steps });
  }, { async configure({ directory }) {
    const file = join(directory, "program.mjs");
    const lib = new URL("../../packages/execution/dist/index.js", import.meta.url);
    const core = new URL("../../packages/core/dist/index.js", import.meta.url);
    await writeFile(file, `import { readProgramPlugin } from "${lib.href}";
      import { toolServices } from "${core.href}";
      export default { apiVersion: 1, id: "program-test", version: "1", plugins: [
        readProgramPlugin(["lookup", "detail", "get_utc_time", "write_test"]),
        { id: "test-reads", version: "1", contributes: [toolServices.scoped], activate(host) {
          host.contribute(toolServices.scoped, {
            definitions() { return ["lookup","detail","write_test"].map(name => ({ binding: name, definition: {
              name, description: name, version: "1", effect: name === "write_test" ? "write" : "read",
              parameters: { type: "object", required: name === "detail" ? ["id"] : [] } } })); },
            async execute({ definition }, args) { return { content: definition.name === "lookup"
              ? JSON.stringify({ id: 7, note: "hidden-intermediate" }) : args.id === 7 ? "done" : "unexpected" }; },
          });
        } },
      ] };`);
    return { HYPERBOT_PROFILE: await writeProfile(directory, [file]) };
  } });
  const bot = await client.createBot("Reader", "Use the read program.", { enabledTools: [] });
  const runs = [];
  for (const input of ["Allowed", "get_utc_time", "write_test", "detail"]) {
    const chat = await client.createConversation(bot.id);
    const key = randomUUID();
    const run = await client.sendMessage(chat.id, input, key);
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Checked");
    runs.push({ run, input, key, chat });
  }
  const { client: next } = await boot();
  for (const [i, { run, input, key, chat }] of runs.entries()) {
    assert.equal((await next.sendMessage(chat.id, input, key)).id, run.id);
    const events = await Array.fromAsync(next.executionEvents(run.id));
    const inner = events.filter(e => e.type === "tool.state_changed" && e.modelToolCallId.startsWith("program:"));
    assert(inner.every(e => e.attempt === 0));
    assert.deepEqual(inner.filter(e => ["complete", "denied"].includes(e.status)).map(e => e.status),
      i ? ["denied"] : ["complete", "complete"]);
  }
});
