import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { testDirectory } from "../support/process.mjs";
import { repositoryCases } from "../support/execution/repositories.mjs";
import { attempt, executeTurn, executionClient } from "../support/execution/run.mjs";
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

test("repository preflight uses only public inputs and distinguishes Git failures from sandbox errors", async t => {
  const directory = await testDirectory(t, "repository-inputs-");
  const keys = ["django-13344", "django-13449", "django-14631", "django-15629", "django-16560",
    "xarray-6992", "sphinx-7590", "sympy-13878"];
  await writeFile(join(directory, "repositories.json"), JSON.stringify(keys.map(key => ({ key, issue: "Example" }))));
  for (const key of keys) {
    await writeFile(join(directory, key + ".zip"), "snapshot");
    await writeFile(join(directory, key + ".tests"), "private");
  }
  let result, grading = false;
  const runner = { async run({ code, inputs }) {
    assert.deepEqual(inputs.map(i => Buffer.from(i.data, "base64").toString()),
      grading ? ["snapshot", "private", "patch"] : ["snapshot", "patch"]);
    assert.equal(code.includes("tests.diff"), grading);
    assert.match(code, /--exclude='\*\/tests\/\*' --exclude='\*\/conftest.py' --include='django\/\*.py'/);
    return result;
  } };
  const cases = await repositoryCases(runner, directory);
  for (const { turns } of cases) {
    for (const turn of turns) {
      assert.deepEqual(turn.files, [{ name: "source.zip", bytes: Buffer.from("snapshot") }]);
      assert.match(turn.prompt, /workspace_zip.*PYTHONPATH="\$PWD"/);
      assert.doesNotMatch(turn.prompt, /private tests|Each call starts fresh|PYTHONPATH=\/work/);
    }
    assert.match(turns[1].prompt, /intermediate_filename[\s\S]*source_artifact_id/);
  }
  const commands = [];
  const controls = await repositoryCases({ async run({ code }) {
    commands.push(code);
    return commands.length === 1 ? { exitCode: 43 } : { exitCode: 0, stdout: "59 passed" };
  } }, directory);
  const sympy = controls.find(c => c.id === "sympy-13878").turns[1];
  assert.equal(await sympy.judgePatch(Buffer.alloc(0), undefined, true), "regression_failed");
  assert.match(commands[0], /-k test_laplace/);
  assert.equal(await sympy.judgePatch(Buffer.from("patch")), "pass");
  assert.doesNotMatch(commands[1], / -k /);
  const { preflight, judgePatch } = cases[0].turns[1];
  assert.deepEqual(await preflight(Buffer.alloc(0)), { status: "empty" });
  const patch = Buffer.from("patch");
  for (const [exitCode, stdout, expected] of [[0, "2\n", "clean"], [0, "0", "no_source_changes"],
    [1, "", "apply_failed"], [128, "", "apply_failed"], [40, "", "harness_error"], [0, "bad", "harness_error"]]) {
    result = { status: "completed", exitCode, stdout };
    assert.equal((await preflight(patch)).status, expected);
  }
  result = { status: "timed_out", exitCode: 1 };
  assert.equal((await preflight(patch)).status, "harness_error");
  grading = true;
  result = { exitCode: 0, stdout: "OK" };
  assert.equal(await judgePatch(patch), "incomplete_suite");
  result.stdout = "Ran 13 tests in 1s\nOK";
  assert.equal(await judgePatch(patch), "pass");
});

test("repository approval requires a clean patch and grading requires identical downloaded bytes", async () => {
  const name = "fix.patch", tool = "save_text_artifact", text = "diff ✓\n";
  for (const [status, download, expected] of [["apply_failed", text, "invalid_patch"],
    ["harness_error", text, "harness_error"], ["clean", text.trim(), "wrong_delivery"], ["clean", text, "pass"]]) {
    let approved = false, cancelled = false, graded = false;
    const client = {
      createRun: () => ({ id: "run" }),
      getRun: () => ({ state: approved ? "succeeded" : "waiting_user" }),
      listActions: () => [{ status: "pending", runId: "run", botId: "bot", kind: "approval",
        toolName: tool, parameters: { name, text } }],
      listArtifacts: () => approved ? [{ id: "download", name }] : [],
      resolveAction() { approved = true; },
      cancelRun() { cancelled = true; },
      downloadArtifact: () => new Blob([download]),
      runUsage: () => ({ totals: { calls: 1 } }),
    };
    const turn = { name, tool, files: [], preflight(bytes) {
      assert.deepEqual(bytes, Buffer.from(text));
      assert(!approved);
      return { status };
    }, judgePatch(bytes) {
      graded = true;
      assert.deepEqual(bytes, Buffer.from(text));
      return "pass";
    } };
    const metrics = { sandboxCalls: 0, nonzeroExits: 0, drafts: 0, calls: 0 };
    const evidence = { get: () => ({ calls: 1, errors: 0, drafts: 1, resumed: 0, timedOut: 0 }) };
    const draft = { get: () => ({ drafts: 1, matches: 0 }) };
    assert.equal(await executeTurn({ client, evidence, draft }, { id: "bot" }, "chat", turn, AbortSignal.timeout(5000), metrics), expected);
    assert.equal(approved, status === "clean");
    assert.equal(cancelled, !approved);
    assert.equal(graded, expected === "pass");
    assert.equal(metrics.draftMatch, "different");
    assert.equal(metrics.deliveryMatch, approved ? graded : undefined);
  }
});

test("repository approval matches an actual sandbox draft to the downloaded patch", {
  timeout: 120_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const name = "fix.patch", text = "--- a/code.py\n+++ b/code.py\n@@ -1 +1 @@\n-1\n+2\n";
  const fake = await startFakeModel(t, (body, response) => {
    const replies = body.messages.filter(m => m.role === "tool");
    const invoke = (tool, args) => ({ role: "assistant", content: null, tool_calls: [{ id: randomUUID(),
      type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] });
    const message = !replies.length ? invoke("sandbox_bash", {
      code: 'cat > "$HB_OUTPUT_DIR/fix.patch" <<\'PATCH\'\n' + text + "PATCH", intermediate_filename: name,
    }) : replies.length === 1 ? invoke("save_text_artifact", {
      name, format: "text", source_artifact_id: replies[0].content.match(/Artifact ID: ([a-f0-9-]+)/)?.[1],
    }) : { role: "assistant", content: "Done." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const stack = await executionClient(t, { name: "fixture", url: fake.url }, { repositories: true });
  const item = { id: "fixture", turns: [{ name, tool: "save_text_artifact", files: [], prompt: "Submit the patch.",
    preflight: bytes => ({ status: bytes.equals(Buffer.from(text)) ? "clean" : "apply_failed" }),
    judgePatch: bytes => bytes.equals(Buffer.from(text)) ? "pass" : "invalid_patch" }] };
  const row = await attempt(stack, item, t.signal);
  assert.equal(row.outcome, "pass");
  assert.equal(row.drafts, 1);
  assert.equal(row.draftMatch, "matched");
  assert.equal(row.deliveryMatch, true);
  assert.equal(row.calls, 3);
});

test("repository delivery records a bounded model failure after approval without grading", { timeout: 45_000 }, async t => {
  const name = "fix.patch", tool = "save_text_artifact";
  const fake = await startFakeModel(t, (body, response) => {
    if (body.messages.some(m => m.role === "tool")) {
      response.writeHead(402, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "private provider text", type: "billing" } }));
      return;
    }
    modelReply(response, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
      function: { name: tool, arguments: JSON.stringify({ name, format: "text", text: "inline patch" }) } }],
    }, { id: randomUUID(), model: "fixture" });
  });
  const stack = await executionClient(t, { name: "fixture", url: fake.url }, { repositories: true });
  const item = { id: "fixture", turns: [{ name, tool, files: [], prompt: "Submit.",
    preflight: () => ({ status: "clean" }), judgePatch: () => "pass" }] };
  const row = await attempt(stack, item, t.signal);
  assert.equal(row.draftMatch, "none");
  assert.equal(row.stage, "delivery");
  assert.equal(row.outcome, "model_error");
  assert.equal(row.modelFailure, "model_http_402");
  assert.equal(row.deliveryMatch, undefined);
  assert(!JSON.stringify(row).includes("private provider text"));
});
