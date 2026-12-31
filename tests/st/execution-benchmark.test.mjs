import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { attempt, executionClient } from "../support/execution/run.mjs";
import { benchmarkCases, humanEval, officeCases } from "../support/execution/cases.mjs";
import { modelReply, startFakeModel } from "../support/openai.mjs";

test("execution scoring checks the downloaded file and the approval boundary", { timeout: 90_000 }, async t => {
  let name, text, retry;
  const fake = await startFakeModel(t, (body, response) => {
    const done = body.messages.some(m => m.role === "tool") && !retry;
    const message = done ? { role: "assistant", content: "CANCELLED" } : {
      role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "save_text_artifact", arguments: JSON.stringify({ name, format: "text", text }) } }],
    };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const stack = await executionClient(t, { name: "fixture", url: fake.url });
  const cases = officeCases();
  assert.equal(cases.length, 10);
  const score = async id => (await attempt(stack, cases.find(c => c.id === id), AbortSignal.timeout(15_000))).outcome;
  name = "net.json";
  text = '{"Y":4,"X":9}';
  assert.equal(await score("archive-1"), "pass");
  text = '{"X":9,"Y":"4"}';
  assert.equal(await score("archive-1"), "wrong_content");
  assert.equal(await score("denial-txt"), "unexpected_action");
  name = "memo.txt";
  text = "Review pending";
  assert.equal(await score("denial-txt"), "pass");
  retry = true;
  assert.equal(await score("denial-txt"), "repeat_action");
});

test("public judges withhold tests and reject a zero exit without verification", async () => {
  await assert.rejects(humanEval(new URL(import.meta.url)), /checksum mismatch/);
  const runner = { async run(request) {
    assert.equal(request.inputs[0].name, "solution.py");
    return { status: "completed", exitCode: 0, stdout: "" };
  } };
  const cases = benchmarkCases([], runner, {
    contests: [{ name: "42. Example", description: "Print 1", public_tests: { input: ["1"], output: ["1"] },
      private_tests: { input: ["secret input"], output: ["1"] } }],
    hard: [{ task_id: "Example/1", complete_prompt: "def f():", test: "secret test" }],
    sheets: [{ id: 1, prompt: "Look up A1", address: "A1", sheet: "S", workbook: "", expected: [["secret cell"]] }],
  });
  for (const { turns: [turn] } of cases.slice(0, 3)) {
    assert(!turn.prompt.includes("secret"));
    assert.equal(await turn.check(Buffer.from("raise SystemExit(0)")), false);
  }
  assert.equal(cases[2].turns[0].check(Buffer.from('[["secret cell"]]')), true);
});

test("investigation rejects early writes and unsupported claims before the repair turn", async t => {
  let early = true;
  const fake = await startFakeModel(t, (body, response) => {
    const message = early ? { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
      function: { name: "save_text_artifact", arguments: JSON.stringify({ name: "fix.patch", format: "text", text: "skip" }) } }],
    } : { role: "assistant", content: "Everything is fixed." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const stack = await executionClient(t, { name: "fixture", url: fake.url }, { repositories: true });
  const item = { id: "fixture", category: "fixture", turns: [
    { inspect: true, files: [], prompt: "Investigate the cause without writing." },
    { tool: "save_text_artifact", name: "fix.patch", files: [], prompt: "Implement it." },
  ] };
  for (const outcome of ["unexpected_action", "missing_inspection"]) {
    const row = await attempt(stack, item, AbortSignal.timeout(20_000));
    assert.equal(row.outcome, outcome);
    assert.equal(row.turns, 1);
    assert.equal(row.inspectionCalls, 1);
    early = false;
  }
});
