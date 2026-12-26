import { testDirectory } from "./support/process.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { toolServices } from "../packages/core/dist/index.js";
import { activateHyperbotProfile } from "../packages/platform/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import {
  localBashToolsPlugin, runLocalBash, sandboxRunnerService, sandboxToolsPlugin,
} from "../packages/sandbox/dist/index.js";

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
  const { localSandbox } = await import("../packages/sandbox/upstream/dsh-local.mjs");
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

test("model shell isolates runs, server data, environment and loopback", async t => {
  const sibling = await testDirectory(t, "hyperbot-private-");
  const files = [".env", "session.json", "hyperbot.sqlite"].map(name => join(sibling, name));
  for (const file of files) await writeFile(file, "fixture-secret");
  const host = await activatePlugins([localBashToolsPlugin({ env: {} })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const run = async (command, runId = "one", mode) => JSON.parse((await provider.execute(
    provider.definitions()[0], { command, mode }, { runId, signal: AbortSignal.timeout(20000) },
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
  assert.deepEqual(paths.stdout.trim().split("\n"), ["/usr/bin:/bin", first.stdout.trim(), first.stdout.trim()]);
  const result = await run("cat marker; echo $HYPERBOT_TEST_PYTHON; cat " + files.map(f => JSON.stringify(f)).join(" "));
  assert.equal(result.stdout, "here\n\n");
  assert.notEqual(result.exitCode, 0);
  assert.notEqual((await run("cat marker", "two")).exitCode, 0);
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
