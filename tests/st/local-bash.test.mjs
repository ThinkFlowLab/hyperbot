import { testDirectory } from "../support/process.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { toolServices } from "../../packages/core/dist/index.js";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import {
  localBashToolsPlugin, runLocalBash, sandboxRunnerService, sandboxToolsPlugin,
} from "../../packages/sandbox/dist/index.js";
import { shellReceipt } from "../../packages/sandbox/dist/local-tools.js";

test("local_bash confines workspace-write and fails closed when no runner", async (t) => {
  const workspace = await testDirectory(t, "hyperbot-local-bash-");
  await writeFile(join(workspace, "note.txt"), "from-workspace");
  // Not under tmpdir(): the bwrap runner mounts a tmpfs on /tmp, which would hide a leak written there.
  const outsideDir = await mkdtemp(join(process.cwd(), ".hyperbot-local-outside-"));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outside = join(outsideDir, "leak.txt");

  const ok = await runLocalBash({
    command: "cat note.txt && echo ok",
    workspaceRoot: workspace,
    mode: "workspace-write",
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(ok.status, "completed");
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /from-workspace/);
  assert.match(ok.stdout, /ok/);
  assert.ok(ok.enforcement === "full" || ok.enforcement === "partial");

  const leak = await runLocalBash({
    command: `echo leaked > ${JSON.stringify(outside)}; echo after`,
    workspaceRoot: workspace,
    mode: "workspace-write",
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(leak.status, "completed");
  await assert.rejects(() => readFile(outside, "utf8"));

  // Force an unusable platform through the shared provider internals when available.
  const { localSandbox } = await import("../../packages/sandbox/upstream/dsh-local.mjs");
  const provider = await localSandbox();
  const previous = provider.internals;
  provider.internals = { platform: "aix" };
  provider.selectedRunner = undefined;
  t.after(() => {
    provider.internals = previous;
    provider.selectedRunner = undefined;
  });
  const denied = await runLocalBash({
    command: "echo should-not-run",
    workspaceRoot: workspace,
    mode: "read-only",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(denied.status, "sandbox_unavailable");
  assert.match(denied.stderr, /SANDBOX_UNAVAILABLE|no sandbox backend|refusing/i);
});

async function writeLocalBashProfile(directory) {
  const extension = join(directory, "local-bash-extension.mjs");
  await writeFile(extension, `
    import { localBashToolsPlugin } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "packages/sandbox/dist/index.js")).href)};
    export default { apiVersion: 1, id: "local-bash-example", version: "1", plugins: [localBashToolsPlugin()] };
  `);
  const profile = join(directory, "profile.json");
  await writeFile(profile, JSON.stringify({ base: "application", extensions: [extension] }));
  return profile;
}

test("local_bash is offered by default on personal and application profiles, and omitted on minimal", async (t) => {
  const directory = await testDirectory(t, "hyperbot-local-default-");
  for (const profile of ["application", "personal"]) {
    const { host } = await activateHyperbotProfile({
      database: ":memory:",
      profile,
      worker: { url: "http://127.0.0.1:1", token: "fixture" },
      env: { HYPERBOT_DOCKER_COMMAND: join(directory, "missing-docker"), HYPERBOT_LOCAL_WORKSPACE: directory },
    });
    t.after(() => host.close());
    const scopedLocal = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "local-bash-tools");
    assert.ok(scopedLocal, `${profile} should offer local_bash by default`);
    assert.deepEqual(scopedLocal.value.definitions().map(({ definition }) => definition.name), ["local_bash", "export_local_file"]);
  }
  const { host: minimalHost } = await activateHyperbotProfile({
    database: ":memory:",
    profile: "minimal",
    worker: { url: "http://127.0.0.1:1", token: "fixture" },
    env: { HYPERBOT_DOCKER_COMMAND: join(directory, "missing-docker"), HYPERBOT_LOCAL_WORKSPACE: directory },
  });
  t.after(() => minimalHost.close());
  const minimalLocal = minimalHost.collect(toolServices.scoped).find(({ owner }) => owner.id === "local-bash-tools");
  assert.equal(minimalLocal, undefined, "minimal should not offer local_bash unless a profile extension opts in");
});

test("a profile extension registers local_bash without replacing the Docker sandbox tools", async (t) => {
  const directory = await testDirectory(t, "hyperbot-local-compose-");
  const docker = join(directory, "docker");
  await writeFile(docker, `#!/bin/sh
[ "$#" -eq 5 ] && [ "$1 $2 $3 $4 $5" = "image inspect --format {{.Id}} hyperbot-sandbox:python3.12" ] || exit 1
printf '%s\n' 'sha256:${"a".repeat(64)}'
`, { mode: 0o700 });

  const options = {
    database: ":memory:",
    profile: await writeLocalBashProfile(directory),
    worker: { url: "http://127.0.0.1:1", token: "fixture" },
    env: {
      HYPERBOT_DOCKER_COMMAND: docker,
      HYPERBOT_LOCAL_WORKSPACE: directory,
    },
  };
  const { host } = await activateHyperbotProfile(options);
  t.after(() => host.close());

  const scopedLocal = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "local-bash-tools");
  assert.ok(scopedLocal);
  assert.deepEqual(scopedLocal.value.definitions().map(({ definition }) => definition.name), ["local_bash", "export_local_file"]);
  const { definition } = scopedLocal.value.definitions()[0];
  assert.equal(definition.effect, "read");
  assert.deepEqual(definition.parameters.properties.mode.enum, ["read-only", "workspace-write"]);
  assert.match(definition.description, /Outbound network.*disabled.*web_search.*fetch_webpage/);
  assert.match(definition.description, /PATH=\/usr\/bin:\/bin.*HOME.*TMPDIR.*workspace/);
  assert.match(definition.description, /host CLIs.*credentials.*tokens.*unavailable/i);
  assert.match(definition.description, /do not probe.*granted.*missing permission/i);

  assert.equal(host.provider(sandboxRunnerService)?.id, "docker-task-sandbox");
  const scoped = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "task-sandbox-tools");
  assert.deepEqual(
    scoped?.value.definitions().map(({ definition }) => definition.name) ?? [],
    ["sandbox_python", "sandbox_bash"],
  );
});

test("local_bash plugin executes under the configured workspace", async (t) => {
  const workspace = await testDirectory(t, "hyperbot-local-plugin-");
  await writeFile(join(workspace, "marker.txt"), "plugin-ok");

  const host = await activatePlugins([localBashToolsPlugin({ workspaceRoot: workspace })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const offer = provider.definitions()[0];
  const reply = await provider.execute(offer, { command: "cat marker.txt" }, {
    runId: "run",
    signal: AbortSignal.timeout(20_000),
  });
  const body = JSON.parse(reply.content);
  if (process.platform === "linux" && body.status === "sandbox_unavailable") {
    assert.match(body.stderr, /bubblewrap/);
    return;
  }
  assert.equal(body.status, "completed");
  assert.equal(body.exitCode, 0);
  assert.match(body.stdout, /plugin-ok/);
  assert.equal(body.mode, "workspace-write");
});

test("explicit run scope isolates follow-ups, server data, environment and loopback", async t => {
  const sibling = await testDirectory(t, "hyperbot-private-");
  const files = [".env", "session.json", "hyperbot.sqlite"].map(name => join(sibling, name));
  for (const file of files) await writeFile(file, "fixture-secret");
  const host = await activatePlugins([localBashToolsPlugin({ env: { HYPERBOT_LOCAL_WORKSPACE_SCOPE: "run" } })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const chat = { botId: "bot", userId: "user", appId: null, groupId: null, conversationId: "shared" };
  assert.equal(provider.definitions(chat)[2].definition.name, "local_apply_patch");
  const run = async (command, runId = "one", mode) => JSON.parse((await provider.execute(
    provider.definitions(chat)[0], { command, mode }, { ...chat, runId, signal: AbortSignal.timeout(20000) },
  )).content);
  assert.equal((await run("echo unsafe", "one", "danger-full-access")).status, "invalid_request");
  const first = await run("echo here > marker && pwd");
  if (process.platform === "linux" && first.status === "sandbox_unavailable") {
    assert.match(first.stderr, /bubblewrap/);
    return;
  }
  assert.equal(first.exitCode, 0, first.stderr);
  assert.notEqual(first.stdout.trim(), process.cwd());
  const paths = await run('printf "%s\\n" "$PATH" "$HOME" "$TMPDIR"');
  const work = first.stdout.trim();
  const [path, home, temp] = paths.stdout.trim().split("\n");
  const commands = process.platform === "linux" ? "/opt/hyperbot-python/commands"
    : join(homedir(), ".local", "share", "hyperbot", "shell-python", "commands");
  assert.ok(path === "/usr/bin:/bin" || path === commands + ":/usr/bin:/bin");
  assert.equal(home, work);
  assert.equal(temp, process.platform === "linux" ? "/tmp" : work);
  if (process.platform === "linux") {
    const scratch = await run('test "$TMPDIR" != "$PWD" && echo temporary > "$TMPDIR/probe" && test -s "$TMPDIR/probe"');
    assert.equal(scratch.exitCode, 0, scratch.stderr);
    assert.equal((await run('test ! -e "$TMPDIR/probe"')).exitCode, 0);
    const readOnly = await run('printf "%s" "$TMPDIR"', "one", "read-only");
    assert.equal(readOnly.stdout, work);
  }
  const result = await run("cat marker; echo $HYPERBOT_TEST_PYTHON; cat " + files.map(f => JSON.stringify(f)).join(" "));
  assert.equal(result.stdout, "here\n\n");
  assert.notEqual(result.exitCode, 0);
  assert.notEqual((await run("cat marker", "two")).exitCode, 0);
  const edit = provider.definitions(chat)[2];
  const isolated = await provider.execute(edit, { patch: "*** Begin Patch\n*** Delete File: marker\n*** End Patch" },
    { ...chat, runId: "two", signal: t.signal });
  assert.equal(JSON.parse(isolated.content).status, "invalid_request");
  assert.equal((await run("cat marker")).stdout, "here\n");
  assert.notEqual((await run("touch second", "one", "read-only")).exitCode, 0);
  const { createServer } = await import("node:net");
  const server = createServer(socket => socket.end());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  assert.notEqual((await run("echo test > /dev/tcp/127.0.0.1/" + server.address().port)).exitCode, 0);
});

test("oversized local_bash receipts preserve JSON and both channels", async t => {
  const host = await activatePlugins([localBashToolsPlugin({ env: {} })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const { content } = await provider.execute(provider.definitions()[0], {
    command: `for ((i=0;i<14000;i++)); do printf '📚"\\n'; printf '错误\\t' >&2; done`,
  }, { runId: "long", signal: AbortSignal.timeout(20000) });
  assert.ok(Buffer.byteLength(content) <= 128000);
  const receipt = JSON.parse(content);
  if (process.platform === "linux" && receipt.status === "sandbox_unavailable") {
    assert.match(receipt.stderr, /bubblewrap/);
    return;
  }
  assert.equal(receipt.exitCode, 0);
  assert.deepEqual(receipt.truncation, { stdout: true, stderr: true });
  assert.match(receipt.stdout, /^📚"\n/);
  assert.match(receipt.stderr, /^错误\t/);
  assert.ok(receipt.stdout.isWellFormed() && receipt.stderr.isWellFormed());
});

test("private local commands report the confined toolchain once and observe same-size Python edits", async t => {
  const host = await activatePlugins([localBashToolsPlugin({ env: {} })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const run = async (command, runId = "one") => JSON.parse((await provider.execute(
    provider.definitions()[0], { command }, { runId, signal: t.signal },
  )).content);
  const first = await run("command -v grep; command -v rg || true; echo ready");
  if (first.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  assert.equal(first.workspace, "created");
  assert.ok(first.environment.available.includes("grep"));
  assert.equal(first.environment.available.includes("rg"), first.stdout.includes("/rg\n"));
  assert.equal(first.environment.missing.includes("rg"), !first.stdout.includes("/rg\n"));
  assert.equal(first.stdout.trim().split("\n").at(-1), "ready");
  const second = await run("ls | grep -q '^missing$' || echo ok");
  assert.equal(second.workspace, "resumed");
  assert.equal(second.environment, undefined);
  assert.equal(second.stdout, "ok\n");
  assert.deepEqual((await run("true", "two")).environment, first.environment);
  if (first.environment.available.includes("python3")) {
    const read = n => run(`echo 'value = ${n}' > example.py
python3 -c 'import os; os.utime("example.py", (1680200000,)*2); import example; print(example.value)'`);
    assert.equal((await read(1)).stdout, "1\n");
    assert.equal((await read(2)).stdout, "2\n");
  }
  if (process.platform === "linux" && first.environment.available.includes("mawk")) {
    const { existsSync } = await import("node:fs");
    if (existsSync("/usr/bin/awk")) assert.equal((await run("echo ok | awk '{print $1}'")).stdout, "ok\n");
  }
});

test("private scratch defaults to conversation isolation across identities, groups, hosted and automated runs", async t => {
  const host = await activatePlugins([localBashToolsPlugin({ env: {} })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const base = { userId: "owner", appId: null, botId: "bot", conversationId: "chat", groupId: null, signal: t.signal };
  const exec = async (runId, command, overrides = {}) => {
    const scope = { ...base, runId, ...overrides };
    return JSON.parse((await provider.execute(provider.definitions(scope)[0], { command }, scope)).content);
  };
  const first = await exec("one", "echo retained > file; pwd");
  if (first.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  const next = await exec("two", "cat file");
  assert.equal(next.stdout, "retained\n");
  assert.equal(next.workspace, "resumed");
  assert.ok(next.environment.available.includes("ls"));
  assert.match(provider.definitions(base)[0].definition.description, /private conversation/);
  const other = [{ userId: "other" }, { appId: "app" }, { botId: "other" }, { conversationId: "other" },
    { groupId: "group" }, { triggerSource: "schedule" }, { hostExecution: {} }, { conversationId: undefined }];
  for (const [i, overrides] of other.entries()) {
    const scope = { ...base, ...overrides, runId: "other-" + i };
    const exportTool = provider.definitions(scope)[1];
    const result = await provider.execute(exportTool, { path: "file" }, scope);
    assert.equal(result.artifact, undefined);
    const isolated = await exec(scope.runId, "test ! -e file", overrides);
    assert.equal(isolated.exitCode, 0, isolated.stderr);
    if (scope.groupId || scope.triggerSource || scope.hostExecution || !scope.conversationId) {
      await exec(scope.runId, "echo private > marker", overrides);
      const followUp = await exec(scope.runId + "-next", "test ! -e marker", overrides);
      assert.equal(followUp.workspace, "created");
      assert.equal(followUp.exitCode, 0, followUp.stderr);
    }
  }
  const file = await provider.execute(provider.definitions(base)[1], { path: "file" }, { ...base, runId: "two" });
  assert.equal(file.artifact.bytes.toString(), "retained\n");
  await host.close();
  await assert.rejects(readFile(join(first.stdout.trim(), "file")), { code: "ENOENT" });
});

test("private local_apply_patch applies literal diffs, rejects bad context and checks scope again", async t => {
  const env = { HYPERBOT_LOCAL_WORKSPACE_SCOPE: "conversation" };
  assert.throws(() => localBashToolsPlugin({ env, workspaceRoot: "/tmp" }), /unset HYPERBOT_LOCAL_WORKSPACE/);
  const host = await activatePlugins([localBashToolsPlugin({ env })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const scope = { userId: "owner", botId: "bot", appId: null, groupId: null, conversationId: "chat", runId: "edit", signal: t.signal };
  const [shell, , patch] = provider.definitions(scope);
  assert.equal(patch.definition.name, "local_apply_patch");
  const execute = async (tool, args, overrides) => JSON.parse((await provider.execute(tool, args, { ...scope, ...overrides })).content);
  const diff = "--- a/note\n+++ b/note\n@@ -1,2 +1,2 @@\n before\n-old\n+$(touch injected) 'literal'";
  for (const overrides of [{ groupId: "g" }, { triggerSource: "schedule" }, { hostExecution: {} }]) {
    assert.equal(provider.definitions({ ...scope, ...overrides }).length, 2);
    assert.equal((await execute(patch, { patch: diff }, overrides)).status, "invalid_request");
  }
  for (const args of [{ patch: "" }, { patch: diff, command: "touch injected" }, { patch: "a".repeat(32_001) }]) {
    assert.equal((await execute(patch, args)).status, "invalid_request");
  }
  const start = await execute(shell, { command: "printf 'before\\nold\\n' > note" }, { runId: "first" });
  if (start.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  if (!start.environment.available.includes("git")) return t.skip("Git unavailable");
  const invalid = diff + "\n--- a/absent\n+++ b/absent\n@@ -1 +1 @@\n-old\n+new";
  assert.notEqual((await execute(patch, { patch: invalid })).exitCode, 0);
  assert.equal((await execute(shell, { command: "cat note" })).stdout, "before\nold\n");
  const changed = await execute(patch, { patch: diff });
  assert.equal(changed.exitCode, 0, changed.stderr);
  assert.equal((await execute(shell, { command: "test ! -e injected && cat note" }, { runId: "last" })).stdout,
    "before\n$(touch injected) 'literal'\n");
  assert.notEqual((await execute(patch, { patch: diff })).exitCode, 0);
});

test("private project pipelines surface failures through a successful output filter", async t => {
  const host = await activatePlugins([localBashToolsPlugin({ env: {} })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const scope = { userId: "owner", botId: "bot", appId: null, groupId: null, conversationId: "chat", runId: "edit", signal: t.signal };
  const exec = async (command, overrides) => {
    const context = { ...scope, ...overrides };
    return JSON.parse((await provider.execute(provider.definitions(context)[0], { command }, context)).content);
  };
  const pipeline = "(echo failed >&2; exit 7) 2>&1 | tail -n 1";
  const failed = await exec(pipeline);
  if (failed.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  assert.equal(failed.stdout, "failed\n");
  assert.equal(failed.exitCode, 7);
  assert.equal((await exec("set +o pipefail; " + pipeline)).exitCode, 0);
  assert.equal((await exec(pipeline, { groupId: "group", runId: "group" })).exitCode, 0);
  if (failed.environment.available.includes("python3")) {
    const tests = "import unittest\nclass Example(unittest.TestCase):\n    def test_bad(self): self.fail('expected')";
    const result = await exec("cat > test_project.py <<'PY'\n" + tests + "\nPY\npython3 -m unittest -v test_project 2>&1 | tail -25");
    assert.equal(result.exitCode, 1);
    assert.match(result.stdout, /FAILED/);
  }
});

test("private patches verify only after success and separate test failures from edit failures", async t => {
  const host = await activatePlugins([localBashToolsPlugin({ env: {} })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const scope = { userId: "owner", botId: "bot", appId: null, groupId: null, conversationId: "chat", runId: "edit", signal: t.signal };
  const [shell, , patch] = provider.definitions(scope);
  const exec = async (tool, args, overrides) => JSON.parse((await provider.execute(tool, args, { ...scope, ...overrides })).content);
  const add = "*** Begin Patch\n*** Add File: data\n+old\n*** End Patch";
  const run = verify => exec(patch, { patch: add, verify });
  for (const bad of [null, 1, " ", "true\0false", "a".repeat(12_001)]) {
    assert.equal((await run(bad)).status, "invalid_request");
  }
  assert.equal((await exec(patch, { patch: add, verify: "touch leaked" }, { groupId: "group" })).status, "invalid_request");
  const created = await run("(cat data; echo failed >&2; exit 7) | tail -n 1");
  if (created.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  if (!created.environment.available.includes("git")) return t.skip("Git unavailable");
  assert.equal(created.patchApplied, true);
  assert.equal(created.exitCode, 7);
  assert.equal(created.stdout, "old\n");
  assert.equal(created.stderr, "failed\n");
  assert.notEqual(created.enforcement, "none");
  assert.equal((await run("touch unexpected")).patchApplied, false);
  assert.equal((await exec(patch, { patch: "*** Begin Patch", verify: "touch unexpected" })).patchApplied, false);
  const edited = await exec(patch, {
    patch: "--- a/data\n+++ b/data\n@@ -1 +1 @@\n-old\n+new",
    verify: "test ! -e unexpected && grep -x new data",
  }, { runId: "next" });
  assert.equal(edited.workspace, "resumed");
  assert.equal(edited.patchApplied, true);
  assert.equal(edited.exitCode, 0);
  assert.equal(edited.stdout, "new\n");
  assert.equal((await exec(shell, { command: "cat data" })).stdout, "new\n");
});

test("DSH patch blocks edit sandbox files together and reject missing context or unsafe paths", async t => {
  const host = await activatePlugins([localBashToolsPlugin({ env: { HYPERBOT_LOCAL_WORKSPACE_SCOPE: "conversation" } })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const scope = { userId: "owner", botId: "bot", appId: null, groupId: null, conversationId: "chat", runId: "edit", signal: t.signal };
  const [shell, , patch] = provider.definitions(scope);
  const exec = async command => JSON.parse((await provider.execute(shell, { command }, scope)).content);
  const apply = async body => JSON.parse((await provider.execute(patch, {
    patch: "*** Begin Patch\n" + body + "\n*** End Patch",
  }, scope)).content);
  const first = await exec("pwd; printf 'old\\r\\n' > win; printf abc > short; ln -s win link");
  if (first.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  if (!first.environment.available.includes("git")) return t.skip("Git unavailable");
  const add = "*** Add File: folder/new file\n+one\n+two\n*** Add File: literal\n+$(touch unexpected)";
  const created = await apply(add);
  assert.equal(created.exitCode, 0, created.stderr);
  assert.notEqual((await apply(add)).exitCode, 0);
  assert.equal((await exec("test ! -e unexpected && cat literal")).stdout, "$(touch unexpected)\n");
  const change = "*** Update File: folder/new file\n@@\n one\n-two\n+three";
  for (const bad of ["*** Update File: win\n@@\n-missing\n+new", "*** Delete File: ../outside",
    "*** Add File: /outside\n+x", "*** Update File: link\n@@\n-old\n+new", "*** Delete File: .git/config"]) {
    assert.equal((await apply(change + "\n" + bad)).status, "invalid_request");
    assert.equal((await exec("cat 'folder/new file'")).stdout, "one\ntwo\n");
  }
  const changed = await apply([change, "*** Delete File: literal", "*** Update File: " + first.stdout.trim() + "/win",
    "@@", "-old", "+new", "*** Update File: short", "@@", "-abc", "+def"].join("\n"));
  assert.equal(changed.exitCode, 0, changed.stderr);
  assert.equal((await exec("test ! -e literal && cat 'folder/new file' win short")).stdout, "one\nthree\nnew\r\ndef\n");
});

test("local_bash preserves both ends of large streams through capture and JSON limits", async t => {
  // Exercise both limits even on Linux runners without private workspace support.
  const workspaceRoot = await testDirectory(t, "hyperbot-log-streams-");
  const result = await runLocalBash({
    workspaceRoot, mode: "read-only", signal: AbortSignal.timeout(20_000),
    command: `printf 'BEGIN-out'; printf 'BEGIN-err' >&2
      for ((i=0;i<40000;i++)); do printf '🍏abc'; printf '⚠️123' >&2; done
      printf 'END-out'; printf 'END-err' >&2; exit 7`,
  });
  assert.equal(result.status, "completed", result.stderr.slice(0, 200));
  assert.deepEqual(result.truncation, { stdout: true, stderr: true });
  const content = shellReceipt(result);
  const receipt = JSON.parse(content);
  assert.equal(receipt.exitCode, 7);
  assert.ok(Buffer.byteLength(content) <= 128000);
  for (const key of ["out", "err"]) {
    const text = receipt["std" + key];
    assert.ok(text.startsWith("BEGIN-" + key));
    assert.ok(text.endsWith("END-" + key));
    assert.ok(text.isWellFormed() && !text.includes("�"));
    assert.equal(receipt.truncation["std" + key], true);
  }
});

test("command capture rotates the suffix only above the per-stream byte limit", async t => {
  const workspaceRoot = await testDirectory(t, "hyperbot-log-limit-");
  const body = "abcdefghij".repeat(20000);
  const other = body + "xyz" + "0123456789".repeat(35000);
  await writeFile(join(workspaceRoot, "a"), body);
  await writeFile(join(workspaceRoot, "b"), other);
  const result = await runLocalBash({
    command: "cat a; cat b >&2", workspaceRoot, mode: "read-only", signal: AbortSignal.timeout(20000),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.truncation, { stdout: false, stderr: true });
  assert.ok(result.stdout === body);
  assert.ok(result.stderr === other.slice(0, 100000) + "\n[... output omitted ...]\n" + other.slice(-100000));
});
