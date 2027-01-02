import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { testDirectory } from "../support/process.mjs";
import { repositoryCases } from "../support/execution/repositories.mjs";
import { attempt, deliverySteps, executeTurn, executionClient } from "../support/execution/run.mjs";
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
  const denied = await attempt(stack, cases.find(c => c.id === "denial-txt"), AbortSignal.timeout(15_000));
  assert.equal(denied.outcome, "pass");
  assert.equal(denied.fileDelivery.approval, "denied");
  assert.equal(denied.fileDelivery.files, 0);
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
  const keys = ["django-12965", "django-13012"];
  await writeFile(join(directory, "repositories.json"), JSON.stringify(keys.map(key => ({ key, issue: "Example" }))));
  for (const key of keys) {
    await writeFile(join(directory, key + ".zip"), "snapshot");
    await writeFile(join(directory, key + ".tests"), "private");
    await writeFile(join(directory, key + ".expected"), "labels");
  }
  let result, grading = false;
  const runner = { async run({ code, inputs }) {
    assert.deepEqual(inputs.slice(0, 4).map(i => Buffer.from(i.data, "base64").toString()),
      grading ? ["snapshot", "private", "patch", "labels"] : ["snapshot", "patch"]);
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
    assert.equal(turns.length, 1);
    assert(turns[0].prompt.includes("Example"));
    const draft = turns[0].prompt.indexOf("intermediate_filename");
    assert(draft >= 0 && turns[0].prompt.indexOf("source_artifact_id") > draft);
  }
  const { preflight, judgePatch } = cases[0].turns[0];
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
  result = { exitCode: 43 };
  assert.equal(await judgePatch(patch), "regression_failed");
  result = { status: "completed", exitCode: 0, stdout: "verified\n" };
  assert.equal(await judgePatch(patch), "pass");
});

test("repository approval requires a clean patch and grading requires identical downloaded bytes", async () => {
  const name = "fix.patch", tool = "save_text_artifact", text = "diff ✓\n";
  for (const [status, download, expected] of [["apply_failed", text, "invalid_patch"],
    ["harness_error", text, "harness_error"], ["clean", text.trim(), "wrong_delivery"], ["clean", text, "pass"]]) {
    let approved = false, cancelled = false, graded = false;
    const client = {
      postMessage(conversation, message) {
        assert.equal(conversation, "chat");
        assert.deepEqual(message.replyOptions, { progress: { opening: false } });
        return { runs: [{ id: "run" }] };
      },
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

test("the last tool slot can submit an actual sandbox draft before native confirmation", {
  timeout: 120_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const name = "result.txt";
  let calls = 0;
  const fake = await startFakeModel(t, (body, response) => {
    calls++;
    const invoke = (tool, args) => ({ role: "assistant", content: null, tool_calls: [{ id: randomUUID(),
      type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] });
    let message;
    if (calls < 8) {
      message = invoke("sandbox_bash", { code: "echo " + calls });
    } else if (calls === 8) {
      message = invoke("sandbox_bash", { code: 'printf verified > "$HB_OUTPUT_DIR/result.txt"', intermediate_filename: name });
    } else if (calls === 9) {
      const draft = body.messages.findLast(m => m.role === "tool");
      const notice = body.messages.findLast(m => m.role === "user");
      assert.ok(notice.content.includes("One tool iteration remains"));
      assert.ok(notice.content.includes("source_artifact_id"));
      assert.ok(draft.content.startsWith("Artifact ID: "));
      message = invoke("save_text_artifact", {
        name, format: "text", source_artifact_id: draft.content.split("\n")[0].slice("Artifact ID: ".length),
      });
    } else {
      assert.equal(calls, 10);
      assert.ok(!body.tools?.length);
      message = { role: "assistant", content: "Delivered." };
    }
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const stack = await executionClient(t, { name: "fixture", url: fake.url });
  const item = { id: "fixture", turns: [{ name, tool: "save_text_artifact", files: [], prompt: "Deliver the result.",
    check: bytes => bytes.toString() === "verified" }] };
  const row = await attempt(stack, item, t.signal);
  assert.equal(row.outcome, "pass");
  assert.equal(calls, 10);
  assert.deepEqual(row.fileDelivery, { lastToolStep: 9, firstDraftStep: 8, missingOutputs: 0,
    approval: "approved", files: 1 });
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
  assert.deepEqual(row.fileDelivery, { lastToolStep: 2, firstDraftStep: 1, missingOutputs: 0,
    approval: "approved", files: 1 });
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

test("Verified enables private milestones without expanding the repair tool set", { timeout: 90_000 }, async t => {
  const menus = [];
  const fake = await startFakeModel(t, (body, response) => {
    const tools = (body.tools ?? []).map(t => t.function.name);
    menus.push(tools);
    const message = menus.length === 1 && tools.includes("report_progress")
      ? { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "report_progress", arguments: JSON.stringify({ kind: "result", summary: "Reproduced the reported failure." }) } }] }
      : { role: "assistant", content: "No patch delivered." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const stack = await executionClient(t, { name: "fixture", url: fake.url }, { repositories: true });
  const item = { id: "fixture", category: "fixture", turns: [
    { tool: "save_text_artifact", name: "fix.patch", files: [], prompt: "Investigate and send a progress update." },
  ] };
  const row = await attempt(stack, item, AbortSignal.timeout(30_000));
  assert.ok(menus[0]?.includes("report_progress"), JSON.stringify(menus));
  assert.ok(menus[0].includes("sandbox_bash"));
  assert.ok(menus[0].includes("save_text_artifact"));
  const allowed = ["search_session_history", "sandbox_bash", "sandbox_python", "read_artifact", "read_tool_result", "report_progress", "save_text_artifact"];
  assert.deepEqual(menus.flat().filter(name => !allowed.includes(name)), []);
  assert.equal(row.outcome, "missing_action");
  assert.deepEqual(row.fileDelivery, { lastToolStep: 1, firstDraftStep: null, missingOutputs: 0,
    approval: "not_seen", files: 0 });
  assert.equal(row.updates, 1);
  assert.equal(row.progress, true);
  assert.ok(row.firstVisibleMs <= row.firstProgressMs);
  assert.ok(row.longestVisibleGapMs <= row.longestSilenceMs);
  assert.ok(!JSON.stringify(row).includes("Reproduced"));
});

test("delivery evidence counts only the active attempt and excludes private receipts", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE runs (id, execution_attempt);
    CREATE TABLE tool_calls (id, run_id, attempt, name, status, content);
    CREATE TABLE artifacts (id, run_id, intermediate);
    INSERT INTO runs VALUES ('task', 2), ('other', 1);
    INSERT INTO tool_calls VALUES
      ('old','task',1,'sandbox_bash','complete','private'),
      ('other','other',1,'sandbox_bash','complete','private'),
      ('bad','task',2,'sandbox_bash','complete','{"exitCode":0,"status":"output_unavailable"}'),
      ('read','task',2,'read_artifact','complete','{"status":"output_unavailable"}'),
      ('new','task',2,'sandbox_python','complete','private'),
      ('submit','task',2,'save_text_artifact','complete','private');
    INSERT INTO artifacts VALUES ('old','task',1), ('other','other',1), ('new','task',1), ('submit','task',0);`);
  assert.deepEqual(deliverySteps(db, "task"), { lastToolStep: 4, firstDraftStep: 3, missingOutputs: 1 });
  assert.deepEqual(deliverySteps(db, "missing"), { lastToolStep: null, firstDraftStep: null, missingOutputs: 0 });
});
