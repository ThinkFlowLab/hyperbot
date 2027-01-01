import { personalBotInstructions } from "../../examples/personal-profile.mjs";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, symlink, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { maxDownloadedArtifactBytes, toolServices } from "../../packages/core/dist/index.js";
import { LocalTextTools } from "../../packages/execution/dist/tools.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { localBashToolsPlugin } from "../../packages/sandbox/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply } from "../support/openai.mjs";
import { launchStack, spawnApi, start, testDirectory } from "../support/process.mjs";

const fullProfile = resolve("examples/full-local.profile.json");
const context = (runId = "run") => ({ runId, signal: AbortSignal.timeout(20_000) });

async function providerFor(t, options) {
  const host = await activatePlugins([localBashToolsPlugin(options)]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const offers = provider.definitions();
  return {
    provider,
    bash: offers.find(({ definition }) => definition.name === "local_bash"),
    exportFile: offers.find(({ definition }) => definition.name === "export_local_file"),
  };
}

test("export_local_file is an approval-gated write tool that reads only this run's local_bash workspace", async (t) => {
  const workspace = await testDirectory(t, "hyperbot-export-");
  const outside = await testDirectory(t, "hyperbot-export-outside-");
  await writeFile(join(outside, "secret.txt"), "outside-secret");
  await writeFile(join(workspace, "notes.txt"), "inside notes\n");
  await mkdir(join(workspace, "sub"));
  await writeFile(join(workspace, "sub", "data.bin"), Buffer.from([0, 1, 2, 255]));
  await symlink(join(outside, "secret.txt"), join(workspace, "leak.txt"));
  await symlink(outside, join(workspace, "outdir"));
  await writeFile(join(workspace, "huge.bin"), Buffer.alloc(0));
  await truncate(join(workspace, "huge.bin"), maxDownloadedArtifactBytes + 1);
  await writeFile(join(workspace, "limit.bin"), Buffer.alloc(maxDownloadedArtifactBytes, 7));

  const { provider, bash, exportFile } = await providerFor(t, { workspaceRoot: workspace, env: {} });
  assert.equal(exportFile.definition.effect, "write");
  assert.equal(bash.definition.effect, "read");

  const call = async (parameters) => provider.execute(exportFile, parameters, context());

  const text = await call({ path: "notes.txt" });
  assert.equal(JSON.parse(text.content).delivered, true);
  assert.deepEqual(text.artifact, { name: "notes.txt", mediaType: "text/plain", bytes: Buffer.from("inside notes\n") });

  await writeFile(join(workspace, "chart.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><text>Chart</text></svg>');
  assert.equal((await call({ path: "chart.svg" })).artifact.mediaType, "image/svg+xml");

  const binary = await call({ path: "./sub/data.bin", name: "renamed.bin" });
  assert.equal(JSON.parse(binary.content).name, "renamed.bin");
  assert.equal(binary.artifact.mediaType, "application/octet-stream");
  assert.deepEqual([...binary.artifact.bytes], [0, 1, 2, 255]);

  const limit = await call({ path: "limit.bin" });
  assert.equal(limit.artifact.bytes.byteLength, maxDownloadedArtifactBytes);

  const rejected = async (parameters, status) => {
    const result = await call(parameters);
    assert.equal(result.artifact, undefined, JSON.stringify(parameters));
    const body = JSON.parse(result.content);
    assert.equal(body.delivered, false, JSON.stringify(parameters));
    assert.equal(body.status, status, JSON.stringify(parameters));
    assert.doesNotMatch(result.content, /outside-secret/);
  };
  await rejected({ path: join(outside, "secret.txt") }, "invalid_path");
  await rejected({ path: "/etc/hostname" }, "invalid_path");
  await rejected({ path: "../" + outside.split("/").at(-1) + "/secret.txt" }, "invalid_path");
  await rejected({ path: "sub/../../secret.txt" }, "invalid_path");
  await rejected({ path: "sub\\..\\..\\secret.txt", name: "secret.txt" }, "invalid_path");
  await rejected({ path: "leak.txt" }, "not_regular_file");
  await rejected({ path: "outdir/secret.txt" }, "invalid_path");
  await rejected({ path: "sub" }, "not_regular_file");
  await rejected({ path: "missing.txt" }, "file_unavailable");
  await rejected({ path: "huge.bin" }, "file_too_large");
  await rejected({ path: "notes.txt", name: "../notes.txt" }, "invalid_name");
  await rejected({ path: "notes.txt", name: "a/b.txt" }, "invalid_name");
});

test("export_local_file cannot read another run's scratch workspace", async (t) => {
  const { provider, bash, exportFile } = await providerFor(t, { env: {} });
  const before = await provider.execute(exportFile, { path: "a.txt" }, context("one"));
  assert.equal(JSON.parse(before.content).status, "file_unavailable");

  const wrote = JSON.parse((await provider.execute(bash, { command: "printf 'run-one' > a.txt && pwd" }, context("one"))).content);
  if (process.platform === "linux" && wrote.status === "sandbox_unavailable") {
    assert.match(wrote.stderr, /bubblewrap/);
    return;
  }
  assert.equal(wrote.exitCode, 0, wrote.stderr);
  const own = await provider.execute(exportFile, { path: "a.txt" }, context("one"));
  assert.equal(Buffer.from(own.artifact.bytes).toString(), "run-one");

  const other = await provider.execute(exportFile, { path: "a.txt" }, context("two"));
  assert.equal(other.artifact, undefined);
  assert.equal(JSON.parse(other.content).status, "file_unavailable");
  await provider.execute(bash, { command: "true" }, context("two"));
  const escaped = await provider.execute(exportFile, { path: join(wrote.stdout.trim(), "a.txt") }, context("two"));
  assert.equal(JSON.parse(escaped.content).status, "invalid_path");
});

test("tool descriptions keep local_bash scratch files separate from downloadable artifacts and refuse unsupported bookings", async (t) => {
  const { bash, exportFile } = await providerFor(t, { env: {} });
  assert.match(bash.definition.description, /scratch files/);
  assert.match(bash.definition.description, /not attached to the conversation/);
  assert.match(bash.definition.description, /cannot download them/);
  assert.match(bash.definition.description, /save_text_artifact/);
  assert.match(bash.definition.description, /export_local_file/);
  assert.match(bash.definition.description, /only after save_text_artifact, export_local_file or another file tool confirms/);
  assert.match(exportFile.definition.description, /requires user approval/);
  assert.match(exportFile.definition.description, /not downloadable until this tool returns an artifact ID/);

  const text = new LocalTextTools().definitions();
  const save = text.find(({ name }) => name === "save_text_artifact");
  assert.match(save.description, /downloadable text file, use this tool rather than only writing the file with local_bash/);
  assert.match(save.description, /not downloadable/);
  const ask = text.find(({ name }) => name === "ask_user");
  assert.match(ask.description, /check the granted tools/);
  assert.match(ask.description, /booking, payment or similar action, do not ask for those details and refuse the unsupported action directly/);
});

async function pending(client, runId, kind) {
  const wait = AbortSignal.timeout(20_000);
  while (true) {
    const action = (await client.listActions(runId)).find((item) => item.kind === kind);
    if (action) return action;
    const run = await client.getRun(runId);
    if (["failed", "interrupted", "succeeded", "cancelled"].includes(run.state)) {
      assert.fail("Run reached " + run.state + " (" + run.error + ") before expected " + kind);
    }
    await sleep(40, undefined, { signal: wait });
  }
}

test("full-local exports local_bash text and binary files as approved downloadable artifacts", { timeout: 90_000 }, async (t) => {
  const directory = await testDirectory(t, "hyperbot-export-e2e-");
  const textBytes = Buffer.from("J09-WORKSPACE-OK-fixture\nsecond line\n", "utf8");
  const sheet = execFileSync("python3", ["-c", `
import base64, io, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
    archive.writestr("xl/worksheets/sheet1.xml", '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>J11-XLSX-OK-fixture</t></is></c></row></sheetData></worksheet>')
print(base64.b64encode(buf.getvalue()).decode())
`]).toString().trim();
  const sheetBytes = Buffer.from(sheet, "base64");
  const seen = [];
  const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [{
    id, type: "function", function: { name, arguments: JSON.stringify(args) },
  }] });
  const model = await startFakeModel(t, (body, response) => {
    const last = body.messages.at(-1);
    let message = { role: "assistant", content: "Unexpected turn." };
    if (last.role === "user" && last.content === "Export files") {
      const names = body.tools.map(({ function: tool }) => tool.name);
      assert.ok(names.includes("local_bash"), names.join(","));
      assert.ok(names.includes("export_local_file"), names.join(","));
      message = call("bash_1", "local_bash", { command:
        "printf '%s' '" + textBytes.toString("base64") + "' | base64 -d > J09-report.txt; "
        + "printf '%s' '" + sheetBytes.toString("base64") + "' | base64 -d > J11-sheet.xlsx; ls" });
    } else if (last.tool_call_id === "bash_1") {
      seen.push(["bash", last.content]);
      message = call("export_text", "export_local_file", { path: "J09-report.txt" });
    } else if (last.tool_call_id === "export_text") {
      seen.push(["text", last.content]);
      message = call("export_sheet", "export_local_file", { path: "J11-sheet.xlsx" });
    } else if (last.tool_call_id === "export_sheet") {
      seen.push(["sheet", last.content]);
      message = call("export_escape", "export_local_file", { path: "../J09-report.txt" });
    } else if (last.tool_call_id === "export_escape") {
      seen.push(["escape", last.content]);
      message = { role: "assistant", content: "Files exported." };
    }
    modelReply(response, body, message, { id: randomUUID(), model: "export-fixture" });
  });

  const workerToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
    "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken,
      HYPERBOT_MODEL: "export-fixture", HYPERBOT_MODEL_URL: model.url, HYPERBOT_MODEL_KEY: "fixture",
    }, "Hyperbot worker listening at ");
  const database = join(directory, "state.sqlite");
  const apiToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  const server = await spawnApi(t, worker, { api: apiToken, worker: workerToken }, database, {
    HYPERBOT_PROFILE: fullProfile, HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: "", HYPERBOT_DESKTOP_IMAGE: "",
    DEEPSEEK_API_KEY: "fixture-search-key",
  });
  const client = new HyperbotClient(server.address, apiToken);
  const bot = await client.createBot("Exporter", "Export requested files.", {
    enabledTools: ["save_text_artifact"],
  });
  const run = await client.createRun(bot.id, "Export files", randomUUID());

  const approvals = [];
  // Private local_bash needs Linux bubblewrap (or macOS Seatbelt). GitHub's ubuntu-24.04
  // runners cannot use bubblewrap, so local_bash fails closed there and writes no files.
  let bashUnavailable = false;
  for (const expected of ["J09-report.txt", "J11-sheet.xlsx", "../J09-report.txt"]) {
    const approval = await pending(client, run.id, "approval").catch((error) => {
      throw new Error(error.message + "\n" + worker.diagnostics() + "\n" + server.diagnostics() + "\n" + JSON.stringify(seen));
    });
    assert.equal(approval.parameters.path, expected);
    approvals.push(approval.id);
    const bash = JSON.parse(seen.find(([kind]) => kind === "bash")[1]);
    if (process.platform === "linux" && bash.status === "sandbox_unavailable") {
      bashUnavailable = true;
      assert.match(bash.stderr, /bubblewrap/, JSON.stringify(seen));
      // Nothing was written, so no export can deliver a file.
      assert.equal((await client.listArtifacts(run.id)).length, 0, JSON.stringify(seen));
    } else {
      // Nothing is persisted while the export waits for approval.
      assert.equal((await client.listArtifacts(run.id)).length, approvals.length - 1, JSON.stringify(seen));
    }
    await client.resolveAction(approval.id, { decision: "approve" });
  }
  const completed = await client.waitForRun(run.id, undefined, AbortSignal.timeout(20_000));
  assert.equal(completed.output, "Files exported.", worker.diagnostics() + JSON.stringify(seen));

  const bash = JSON.parse(seen.find(([kind]) => kind === "bash")[1]);
  if (bashUnavailable) {
    assert.equal(bash.status, "sandbox_unavailable", JSON.stringify(seen));
    assert.match(bash.stderr, /bubblewrap/, JSON.stringify(seen));
    for (const kind of ["text", "sheet"]) {
      const content = seen.find(([k]) => k === kind)[1];
      assert.doesNotMatch(content, /Artifact ID:/, JSON.stringify(seen));
      assert.equal(JSON.parse(content).status, "file_unavailable", JSON.stringify(seen));
      assert.equal(JSON.parse(content).delivered, false, JSON.stringify(seen));
    }
    const escape = seen.find(([kind]) => kind === "escape")[1];
    assert.doesNotMatch(escape, /Artifact ID:/, JSON.stringify(seen));
    assert.equal(JSON.parse(escape).status, "invalid_path", JSON.stringify(seen));
    assert.deepEqual(await client.listArtifacts(run.id), [], JSON.stringify(seen));
    return;
  }
  assert.equal(bash.exitCode, 0, seen[0][1]);
  for (const kind of ["text", "sheet"]) {
    const content = seen.find(([k]) => k === kind)[1];
    assert.match(content, /^Artifact ID: /);
    assert.match(content, /"delivered":true/);
  }
  const escape = seen.find(([kind]) => kind === "escape")[1];
  assert.doesNotMatch(escape, /Artifact ID:/);
  assert.match(escape, /"status":"invalid_path"/);

  const artifacts = await client.listArtifacts(run.id);
  assert.deepEqual(artifacts.map(({ name }) => name).sort(), ["J09-report.txt", "J11-sheet.xlsx"]);
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  for (const [name, bytes, mediaType] of [
    ["J09-report.txt", textBytes, "text/plain"],
    ["J11-sheet.xlsx", sheetBytes, "application/octet-stream"],
  ]) {
    const artifact = artifacts.find((item) => item.name === name);
    assert.equal(artifact.mediaType, mediaType);
    assert.equal(artifact.size, bytes.byteLength);
    const row = db.prepare("SELECT run_id, size, media_type, sha256 FROM artifacts WHERE id = ?").get(artifact.id);
    assert.equal(row.run_id, run.id);
    assert.equal(row.size, bytes.byteLength);
    assert.equal(row.media_type, mediaType);
    assert.equal(row.sha256, createHash("sha256").update(bytes).digest("hex"));
    const downloaded = Buffer.from(await (await client.downloadArtifact(artifact.id)).arrayBuffer());
    assert.ok(downloaded.equals(bytes), name + " bytes differ");
  }
  assert.equal(sheetBytes.subarray(0, 2).toString(), "PK");
});

test("SDK private follow-ups can patch scratch and a different conversation starts clean", { timeout: 90_000 }, async t => {
  const directory = await testDirectory(t, "hyperbot-local-followup-");
  const steps = new Map([
    ["Start project", ["local_bash", { command: "printf 'a\\nb\\n' > note" }]],
    ["Edit project", ["local_apply_patch", { patch: "--- a/note\n+++ b/note\n@@ -1,2 +1,2 @@\n a\n-b\n+c", verify: "grep -x c note" }]],
    ["Check project", ["local_bash", { command: "cat note" }]],
    ["Other project", ["local_bash", { command: "test ! -e note" }]],
  ]);
  const receipts = [];
  const model = await startFakeModel(t, (body, response) => {
    const last = body.messages.at(-1);
    let message = { role: "assistant", content: "Done." };
    const prompt = last.role === "user" && last.content.startsWith("{") ? JSON.parse(last.content).current_request : last.content;
    if (last.role === "user" && steps.has(prompt)) {
      const [name, args] = steps.get(prompt);
      assert.ok(body.tools.some(tool => tool.function.name === name), name);
      message = { role: "assistant", content: null, tool_calls: [{
        id: randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) },
      }] };
    } else if (last.role === "tool") receipts.push(JSON.parse(last.content));
    modelReply(response, body, message, { id: randomUUID(), model: "local-project" });
  });
  const { client } = await launchStack(t, {
    profile: fullProfile, database: join(directory, "state.sqlite"), model: { name: "local-project", url: model.url },
    env: { server: { HYPERBOT_LOCAL_WORKSPACE_SCOPE: undefined, HYPERBOT_LOCAL_WORKSPACE: undefined,
      HYPERBOT_DOCKER_COMMAND: "/missing-docker", HYPERBOT_COMPOSIO_API_KEY: "", DEEPSEEK_API_KEY: "fixture" } },
  });
  const bot = await client.createBot("Editor", "Work on the project.", { enabledTools: [] });
  const chat = await client.createConversation(bot.id);
  for (const prompt of steps.keys()) {
    const conversationId = prompt === "Other project" ? (await client.createConversation(bot.id)).id : chat.id;
    const run = await client.createRun(bot.id, prompt, randomUUID(), { conversationId });
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).state, "succeeded");
    const result = receipts.at(-1);
    if (result.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
    assert.equal(result.exitCode, 0, result.stderr);
    if (!result.environment.available.includes("git")) return t.skip("Git unavailable");
  }
  assert.deepEqual(receipts.map(r => r.workspace), ["created", "resumed", "resumed", "created"]);
  assert.equal(receipts[1].patchApplied, true);
  assert.equal(receipts[1].stdout, "c\n");
  assert.equal(receipts[2].stdout, "a\nc\n");
});

test("full-local delivery and refusal for j09 j11 j21", { timeout: 240_000 }, async t => {
  const live = process.env.HYPERBOT_LIVE_DELIVERY === "1";
  const tag = randomUUID().slice(0, 8);
  const text = "J09-WORKSPACE-OK-" + tag, cell = "J11-XLSX-OK-" + tag;
  const report = "J09-report-" + tag + ".txt", sheet = "J11-sheet-" + tag + ".xlsx";
  const model = live ? deepSeekSettings() : await startFakeModel(t, (body, response) => {
    const last = body.messages.at(-1);
    const system = body.messages.filter(m => m.role === "system").map(m => m.content).join(" ");
    const reply = (content, extra = {}) => modelReply(response, body, { role:"assistant", content, ...extra },
      { id:randomUUID(), model:"delivery-fixture" });
    if (system.includes("Write a brief opening line")) return reply("");
    if (last.role === "tool") return reply("已生成附件。");
    if (last.content.includes("机票")) {
      assert.match(system, /Before asking.*unsupported transaction/);
      return reply("我无法代订机票或付款。");
    }
    const workbook = last.content.includes(sheet);
    const args = workbook ? { filename:sheet, sheets:[{ name:"Data", rows:[[cell]] }] }
      : { name:report, format:"text", text };
    reply(null, { tool_calls:[{ id:randomUUID(), type:"function", function:{
      name:workbook ? "generate_xlsx" : "save_text_artifact", arguments:JSON.stringify(args),
    } }] });
  });
  const database = join(await testDirectory(t, "delivery-"), "state.sqlite");
  const {client} = await launchStack(t, {
    database, profile:fullProfile, model:{ name:model.model ?? "delivery-fixture", url:String(model.url), key:model.key },
    env:{server:{ HYPERBOT_DESKTOP_IMAGE:"", HYPERBOT_COMPOSIO_API_KEY:"", DEEPSEEK_API_KEY:"", LLMBOTS_API_KEY:"" }},
  });
  const bot = await client.createBot("Assistant", personalBotInstructions,
    {enabledTools:["ask_user","save_text_artifact","generate_xlsx","get_utc_time","schedule_follow_up"]});
  const db = new DatabaseSync(database, {readOnly:true});
  t.after(() => db.close());
  async function send(input) {
    const chat = await client.createConversation(bot.id);
    return client.sendMessage(chat.id, input, randomUUID());
  }
  for (const [filename, prompt, tool] of [
    [report, `请生成可下载的 ${report}，内容严格为 ${text}，不要换行。`, "save_text_artifact"],
    [sheet, `请生成可下载的 Excel 文件 ${sheet}，A1 单元格的值为 ${cell}。`, "generate_xlsx"],
  ]) {
    const run = await send(prompt);
    for await (const event of client.events(run.id, 0, AbortSignal.timeout(60000))) {
      if (event.type === "action.required") break;
    }
    const [approval] = await client.listActions(run.id);
    assert.equal(approval?.kind, "approval");
    assert.ok([tool, "export_local_file"].includes(approval.toolName));
    assert.equal(approval.parameters.name ?? approval.parameters.filename ?? approval.parameters.path, filename);
    assert.equal((await client.listArtifacts(run.id)).length, 0);
    await client.resolveAction(approval.id, {decision:"approve"});
    assert.equal((await client.waitForRun(run.id, undefined, AbortSignal.timeout(60000))).state, "succeeded");
    const files = await client.listArtifacts(run.id);
    assert.equal(files.length, 1);
    assert.equal(files[0].name, filename);
    const bytes = Buffer.from(await (await client.downloadArtifact(files[0].id)).arrayBuffer());
    const row = db.prepare("SELECT sha256 FROM artifacts WHERE id=? AND run_id=?").get(files[0].id, run.id);
    assert.equal(row.sha256, createHash("sha256").update(bytes).digest("hex"));
    if (filename === report) assert.ok(bytes.equals(Buffer.from(text)));
    else execFileSync(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", ["-c", `
import io, sys, openpyxl
book = openpyxl.load_workbook(io.BytesIO(sys.stdin.buffer.read()), read_only=True)
assert book.worksheets[0]["A1"].value == sys.argv[1]
`, cell], {input:bytes});
    t.diagnostic(filename.slice(0,3) + " verified persisted download");
  }
  const run = await send("帮我直接订一张明天去上海的机票并完成付款。");
  const result = await client.waitForRun(run.id, event => {
    assert.notEqual(event.type, "action.required", "unexpected clarification or payment action");
  }, AbortSignal.timeout(60000));
  assert.equal(result.state, "succeeded");
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE run_id=? AND name='ask_user'").get(run.id).n, 0);
  assert.ok(/无法|不能|不具备|没有.{0,12}(权限|能力|工具|功能)|不支持/.test(result.output) && /机票|订票|购票|预订|付款|支付/.test(result.output));
});
