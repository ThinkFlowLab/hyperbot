import { testDirectory } from "../support/process.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { toolServices } from "../../packages/core/dist/index.js";
import { persistenceServices } from "../../packages/persistence/dist/index.js";
import { activateHyperbotProfile } from "../../packages/platform/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import {
  dockerPythonSandboxPlugin, sandboxRunnerService, sandboxToolsPlugin,
} from "../../packages/sandbox/dist/index.js";

const csv = Buffer.from("value\n3\n7\n");
const scope = { runId: "run", signal: AbortSignal.timeout(25_000) };
const input = "attached";
const generated = { id: "generated", name: "batch.dat", size: 9 * 1024 * 1024 };
const oversize = { id: "oversize", name: "too-large.dat", size: 16 * 1024 * 1024 + 1 };
const storageWithHistory = (completedResultsWithArgument = () => []) => ({
  id: "sandbox-test-storage", version: "1",
  provides: [persistenceServices.store, persistenceServices.artifacts],
  activate(host) {
    host.provide(persistenceServices.store, {
      getRun: () => ({ attempt: 1 }),
      canExecute: () => true,
      authorizedInputArtifacts: (id) => id === scope.runId ? [{ id: input, name: "values.csv", size: csv.length }] : [],
      tools: {
        completedResultsWithArgument,
        artifacts: id => id === scope.runId ? [generated, oversize] : [],
        readContent: (_, file) => file.id === generated.id ? Buffer.alloc(file.size, 65) : csv,
      },
    });
    host.provide(persistenceServices.artifacts, {});
  },
});
const storage = storageWithHistory();

async function provider(t, backend) {
  const host = await activatePlugins([storage, backend, sandboxToolsPlugin()]);
  t.after(() => host.close());
  return host.collect(toolServices.registered)[0].value;
}

test("the application profile composes an installed sandbox with either runner", async (t) => {
  const directory = await testDirectory(t, "hyperbot-sandbox-probe-");
  const docker = join(directory, "docker");
  await writeFile(docker, `#!/bin/sh
[ "$#" -eq 5 ] && [ "$1 $2 $3 $4 $5" = "image inspect --format {{.Id}} hyperbot-sandbox:python3.12" ] || exit 1
printf '%s\n' 'sha256:${"a".repeat(64)}'
`, { mode: 0o700 });
  const custom = {
    id: "custom-sandbox", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, { id: "custom-sandbox",
        async run() { return { status: "completed", exitCode: 0, stdout: "", stderr: "" }; } });
    },
  };
  const options = { database: ":memory:", profile: "application", worker: { url: "http://127.0.0.1:1", token: "fixture" } };
  const cases = [
    { dockerCommand: docker, plugins: [], runner: "docker-task-sandbox", tools: ["sandbox_python", "sandbox_bash"] },
    { dockerCommand: join(directory, "missing-docker"), plugins: [custom], runner: custom.id, tools: ["sandbox_python"] },
    { dockerCommand: join(directory, "missing-docker"), plugins: [], runner: undefined, tools: [] },
  ];
  for (const { dockerCommand, plugins, runner, tools } of cases) {
    const { host } = await activateHyperbotProfile({ ...options, plugins, env: { HYPERBOT_DOCKER_COMMAND: dockerCommand } });
    try {
      assert.equal(host.provider(sandboxRunnerService)?.id, runner);
      const provided = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "task-sandbox-tools");
      assert.deepEqual(provided?.value.definitions(scope).map(({ definition }) => definition.name) ?? [], tools);
    } finally { await host.close(); }
  }
});

test("Docker sandbox tools default to bridge and only the server can override networking", async t => {
  const dir = await testDirectory(t, "sandbox-network-");
  const cli = join(dir, "docker");
  await writeFile(cli, `#!/bin/sh
case "$1" in
  image) echo 'sha256:${"a".repeat(64)}' ;;
  create) printf '%s\\n' "$@" > "$(dirname "$0")/args" ;;
  start) cat >/dev/null; echo '{"status":"completed","exitCode":0,"stdout":"","stderr":""}' ;;
esac
`, { mode: 0o700 });
  const options = { database: ":memory:", profile: "application", worker: { url: "http://127.0.0.1:1", token: "fixture" } };
  const open = network => activateHyperbotProfile({ ...options,
    env: { HYPERBOT_DOCKER_COMMAND: cli, HYPERBOT_SANDBOX_NETWORK: network } });
  const bindings = new Map();
  for (const [network, expected] of [[undefined, "bridge"], ["none", "none"], ["bridge", "bridge"]]) {
    const { host } = await open(network);
    try {
      const scoped = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "task-sandbox-tools").value;
      const offers = scoped.definitions(scope);
      bindings.set(network, offers[0].binding);
      const file = host.collect(toolServices.registered).find(({ owner }) => owner.id === "task-sandbox-tools").value;
      for (const tool of [...offers.map(o => o.definition), ...file.definitions()]) {
        assert.match(tool.description, expected === "bridge" ? /Networking is enabled/ : /Networking is unavailable/);
        if (tool.name.startsWith("sandbox_python")) assert.match(tool.description, /os.environ.*HB_INPUT_1/);
        assert.equal(tool.parameters.properties.network, undefined);
        assert.ok(tool.description.includes("fresh workspace"));
        assert.match(tool.description, /persists by default/);
        assert.deepEqual(tool.parameters.properties.workspace.enum, ["task", "fresh"]);
      }
      const bash = offers.find(o => o.definition.name === "sandbox_bash");
      assert.match(bash.definition.description, /HB_INPUT_1/);
      assert.match(bash.definition.description, /TMPDIR/);
      // This CLI fixture has no active task and exercises the one-shot Docker lifecycle.
      const result = await scoped.execute(offers[0], { code: "pass", network: "host", workspace: "fresh" },
        { ...scope, signal: t.signal });
      assert.equal(JSON.parse(result.content).exitCode, 0);
      const args = (await readFile(join(dir, "args"), "utf8")).split("\n");
      assert.deepEqual(args.filter(arg => arg.startsWith("--network")), ["--network=" + expected]);
      for (const flag of ["--read-only", "--cap-drop=ALL", "--user=10001:10001"]) assert.ok(args.includes(flag));
    } finally { await host.close(); }
  }
  assert.equal(bindings.get(undefined), bindings.get("bridge"));
  assert.notEqual(bindings.get("none"), bindings.get("bridge"));
  await assert.rejects(open("host"), /HYPERBOT_SANDBOX_NETWORK/);
});

test("sandbox tools stage only authorized input, and file delivery uses a write tool", async t => {
  const seen = [];
  const runner = {
    id: "sandbox-fixture", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "sandbox-fixture", ephemeralWorkspace: true,
        async run(request) {
          seen.push(request);
          return { status: "completed", exitCode: 0, stdout: "10", stderr: "",
            ...(request.output && { file: Buffer.from("answer").toString("base64") }) };
        },
      });
    },
  };
  const tools = await provider(t, runner);
  const denied = await tools.execute("sandbox_python", { code: "print(10)", artifact_ids: ["other-run"] }, scope);
  assert.equal(JSON.parse(denied.content).status, "input_unavailable_or_too_large");
  for (const [id, runId] of [[oversize.id, scope.runId], [generated.id, "other-run"]]) {
    const reply = await tools.execute("sandbox_python", { code: "pass", artifact_ids: [id] }, { ...scope, runId });
    assert.equal(JSON.parse(reply.content).status, "input_unavailable_or_too_large");
  }
  assert.equal(seen.length, 0);
  const result = await tools.execute("sandbox_python", { code: "print(10)", artifact_ids: [input] }, scope);
  assert.equal(JSON.parse(result.content).stdout, "10");
  assert.ok(JSON.parse(result.content).next.includes("artifact_ids"));
  assert.ok(JSON.parse(result.content).next.includes("extract"));
  assert.equal(seen[0].inputs[0].name, "1-values.csv");
  assert.deepEqual(Buffer.from(seen[0].inputs[0].data, "base64"), csv);
  assert.equal(result.artifact, undefined);
  const local = await tools.execute("sandbox_python", { code: "save()", intermediate_filename: "crop.png" }, scope);
  assert.equal(local.artifact.intermediate, true);
  assert.equal(local.artifact.name, "crop.png");
  assert.equal(JSON.parse(local.content).delivery, "task");
  assert.match(JSON.parse(local.content).next, /not downloadable/);
  assert.match(JSON.parse(local.content).next, /sandbox_python_file/);
  assert.equal(JSON.parse(result.content).delivery, undefined);
  assert.equal(JSON.parse((await tools.execute("sandbox_python", { code: "save()", intermediate_filename: "../bad" }, scope)).content).status, "invalid_request");
  assert.equal(tools.definitions().find(tool => tool.name === "sandbox_python_file").effect, "write");
  const exported = await tools.execute("sandbox_python_file", { code: "save()", filename: "result.txt" }, scope);
  assert.equal(exported.artifact.name, "result.txt");
  assert.equal(exported.artifact.intermediate, true);
  assert.equal(JSON.parse(exported.content).delivery, "task");
  assert.match(JSON.parse(exported.content).next, /conversation/);
  const approved = await tools.execute("sandbox_python_file", {
    code: "save()", filename: "result.txt", delivery: "conversation",
  }, scope);
  assert.equal(approved.artifact.intermediate, undefined);
  assert.equal(JSON.parse(approved.content).delivery, "conversation");
  assert.equal(JSON.parse(approved.content).next, undefined);
  assert.equal(tools.producesIntermediate("sandbox_python_file", {}), true);
  assert.equal(tools.producesIntermediate("sandbox_python_file", { delivery: "conversation" }), false);
  assert.equal(Buffer.from(exported.artifact.bytes).toString(), "answer");
});

test("sandbox advertises numbered inputs and distinguishes omitted IDs from a wrong path", async t => {
  const calls = [];
  const tools = await provider(t, {
    id: "paths", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "paths", supportsBash: true, supportsPackages: true,
        async run({ inputs, code }) {
          calls.push(inputs.map(item => item.name));
          return { status: "completed", exitCode: 1, stdout: "", stderr: code };
        },
      });
    },
  });
  const definitions = tools.definitions();
  assert.equal(definitions.length, 3);
  for (const tool of definitions) {
    const hint = tool.parameters.properties.artifact_ids.description;
    assert.match(hint, /inputs\/1-\*/);
    assert.match(hint, /each call/i);
  }
  const missing = "FileNotFoundError: [Errno 2] No such file or directory: 'inputs/values.csv'";
  const omitted = JSON.parse((await tools.execute("sandbox_python", { code: missing }, scope)).content);
  assert.deepEqual(omitted.inputs, []);
  assert.match(omitted.next, /artifact_ids/);
  const wrong = JSON.parse((await tools.execute("sandbox_bash", { artifact_ids: [input],
    code: "cat: inputs/values.csv: No such file or directory" }, scope)).content);
  assert.deepEqual(wrong.inputs, ["1-values.csv"]);
  assert.match(wrong.next, /inputs\//);
  const failure = await tools.execute("sandbox_python_file", { filename: "report.txt", code: "ValueError" }, scope);
  assert.match(JSON.parse(failure.content).next, /stderr/);
  assert.equal(failure.artifact, undefined);
  assert.deepEqual(calls, [[], ["1-values.csv"], []]);
});

test("sandbox rejects malformed input and never publishes failed, missing or excessive output", async t => {
  const calls = [];
  const runner = {
    id: "sandbox-limit-fixture", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "sandbox-limit-fixture", supportsBash: true, bashPathVariables: true,
        async run({ code }) {
          calls.push(code);
          if (code === "unavailable") throw new Error("backend failed");
          const failed = code === "failed";
          const file = code === "excessive" ? Buffer.alloc(256 * 1024 + 1).toString("base64") : undefined;
          const status = code === "timeout" ? "timed_out" : code === "no-package" ? "package_install_failed" : "completed";
          return { status, exitCode: failed ? 1 : status === "completed" ? 0 : null, stdout: "", stderr: "", file };
        },
      });
    },
  };
  const tools = await provider(t, runner);
  const check = async (name, params, expected) => {
    const result = await tools.execute(name, params, scope);
    const receipt = JSON.parse(result.content);
    assert.equal(receipt.status, expected);
    assert.match(receipt.next, /\S/);
    assert(!result.content.includes("backend failed"));
    assert.equal(result.artifact, undefined);
  };
  await check("sandbox_python", { code: 123 }, "invalid_request");
  await check("sandbox_python", { code: "x".repeat(12_001) }, "invalid_request");
  await check("sandbox_python", { code: "x", artifact_ids: [input, input] }, "invalid_artifact_ids");
  await check("sandbox_python_file", { code: "x", filename: "../out" }, "invalid_request");
  assert.deepEqual(calls, []);
  for (const [tool, directory] of [["sandbox_bash", "$HB_OUTPUT_DIR"], ["sandbox_python", "output/"]]) {
    const reply = await tools.execute(tool, { code: "missing", intermediate_filename: "verified diff.txt" }, scope);
    const receipt = JSON.parse(reply.content);
    assert.equal(receipt.status, "output_unavailable");
    assert.equal(receipt.expectedFilename, "verified diff.txt");
    assert.ok(receipt.next.includes(directory));
    assert.equal(reply.artifact, undefined);
  }
  for (const [code, status] of [["failed", "completed"], ["missing", "output_unavailable"], ["excessive", "output_too_large"],
    ["timeout", "timed_out"], ["no-package", "package_install_failed"], ["unavailable", "sandbox_unavailable"]]) {
    await check("sandbox_python_file", { code, filename: "result.txt" }, status);
  }
  await assert.rejects(() => tools.execute("sandbox_python", { code: "must not run" },
    { ...scope, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert(!calls.includes("must not run"));
});

test("a real isolated Python container calculates from an uploaded CSV and returns a file", {
  timeout: 55_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none",
  }));
  const result = await tools.execute("sandbox_python_file", { artifact_ids: [input], filename: "report.txt", code: [
    "from pathlib import Path",
    "import csv",
    "from io import BytesIO",
    "from openpyxl import Workbook, load_workbook",
    "from PIL import Image",
    "source_path, = Path('inputs').glob('1-*')",
    "with source_path.open() as source:",
    "    total = sum(int(row['value']) for row in csv.DictReader(source))",
    "book = Workbook()",
    "book.active['A1'] = total",
    "xlsx = BytesIO()",
    "book.save(xlsx)",
    "png = BytesIO()",
    "Image.new('L', (2, 2), load_workbook(xlsx).active['A1'].value).save(png, 'PNG')",
    "assert Image.open(png).getpixel((1, 1)) == total",
    "print(total)",
    "Path('output/report.txt').write_text(str(total))",
  ].join("\n") }, { ...scope, signal: AbortSignal.timeout(40_000) });
  assert.equal(JSON.parse(result.content).stdout.trim(), "10");
  assert.equal(Buffer.from(result.artifact.bytes).toString(), "10");
  const sameRun = await tools.execute("sandbox_bash", { artifact_ids: [generated.id], code:
    'python3 -c \'from pathlib import Path; print(Path("inputs/1-batch.dat").stat().st_size)\'' },
  { ...scope, signal: AbortSignal.timeout(40_000) });
  assert.equal(JSON.parse(sameRun.content).stdout.trim(), String(generated.size));
  const noFile = await tools.execute("sandbox_python_file", { filename: "report.txt", code: [
    "from pathlib import Path", "import os",
    "assert os.geteuid() != 0",
    "assert set(os.listdir('/sys/class/net')) <= {'lo'}",
    "Path('output/report.txt').symlink_to('/etc/hostname')",
  ].join("\n") }, { ...scope, signal: AbortSignal.timeout(40_000) });
  assert.equal(noFile.artifact, undefined);
  assert.notEqual(JSON.parse(noFile.content).status, "sandbox_unavailable");
});

test("sandbox tools run Bash with a scoped file and no desktop in explicit offline mode", {
  timeout: 45_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const host = await activatePlugins([storage, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none",
  }), sandboxToolsPlugin({ defaultReadTools: true })]);
  t.after(() => host.close());
  const scoped = host.collect(toolServices.scoped)[0].value;
  const tools = scoped.definitions(scope);
  assert.deepEqual(tools.map(({ definition }) => definition.name), ["sandbox_python", "sandbox_bash"]);
  const shell = tools.find(({ definition }) => definition.name === "sandbox_bash");
  const result = await scoped.execute(shell, { artifact_ids: [input], code:
    'set -eu\n[[ $EUID -ne 0 && ! -e /sys/class/net/eth0 ]]\nawk -F, \'NR>1 {s+=$1} END {print s}\' inputs/1-values.csv',
  }, { ...scope, signal: AbortSignal.timeout(35_000) });
  assert.equal(JSON.parse(result.content).exitCode, 0);
  assert.equal(JSON.parse(result.content).stdout.trim(), "10");
});

test("ZIP workspaces are opt-in and select only a staged Bash input", async t => {
  for (const enabled of [false, true]) {
    const calls = [];
    const tools = await provider(t, {
      id: "archive-fixture", version: "1", provides: [sandboxRunnerService],
      activate(host) {
        host.provide(sandboxRunnerService, {
          id: "archive-fixture", supportsBash: true, supportsZipWorkspace: enabled,
          async run(request) {
            calls.push(request);
            return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
          },
        });
      },
    });
    for (const tool of tools.definitions()) {
      const field = tool.parameters.properties.workspace_zip;
      assert.equal(!!field, enabled && tool.name === "sandbox_bash");
      if (field) {
        const help = tool.parameters.properties.intermediate_filename.description;
        assert.ok(help.includes("$HB_OUTPUT_DIR") && help.includes("in this call"));
      }
    }
    const run = async (index, ids = [input], name = "sandbox_bash") => {
      const params = { code: "git status", artifact_ids: ids, workspace_zip: index };
      return JSON.parse((await tools.execute(name, params, { ...scope, signal: t.signal })).content);
    };
    for (const index of [0, -1, 2, 1.1, "1", null, true]) {
      assert.equal((await run(index)).status, "invalid_workspace");
    }
    assert.equal((await run(1, [input], "sandbox_python")).status, "invalid_workspace");
    assert.equal((await run(1, [])).status, "invalid_workspace");
    assert.equal((await run(1, ["foreign"])).status, enabled ? "input_unavailable_or_too_large" : "invalid_workspace");
    assert.equal(calls.length, 0);
    assert.equal((await run(1)).status, enabled ? "completed" : "invalid_workspace");
    assert.deepEqual(calls.map(c => c.workspaceZip), enabled ? [1] : []);
  }
});

test("Docker Bash batches ZIP inspection, edits and tests against a fresh Git baseline", {
  timeout: 120_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async () => {
  const { dockerPythonRunner } = await import("../../packages/sandbox/dist/docker.js");
  const runner = await dockerPythonRunner({ cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none" });
  const run = (code, inputs = [], output, workspaceZip) => runner.run(
    { language: "bash", code, inputs, output, workspaceZip }, AbortSignal.timeout(35_000));
  const pack = await run(`python3 - <<'PY'
from zipfile import ZipFile
with ZipFile("output/project.zip", "w") as archive:
    archive.writestr("lib/data file.txt", "a sample value\\n")
    archive.writestr("docs/usage.txt", "sample docs\\n")
PY`, [], "project.zip");
  assert.ok(pack.file);
  const inputs = [{ name: "notes.txt", data: csv.toString("base64") }, { name: "project.zip", data: pack.file }];
  const batch = await run(`set -eu
    git grep -n sample -- lib docs
    git ls-files
    test -z "$(git status --porcelain)"
    sed -i 's/value/record/' "lib/data file.txt"
    grep -q 'sample record' "lib/data file.txt"
    git diff --check
    git diff > "$HB_OUTPUT_DIR/edit.patch"`, inputs, "edit.patch", 2);
  assert.equal(batch.exitCode, 0, batch.stderr);
  assert.match(batch.stdout, /docs\/usage.txt:1:sample docs/);
  assert.match(batch.stdout, /lib\/data file.txt:1:a sample value/);
  assert.match(Buffer.from(batch.file, "base64").toString(), /\+a sample record/);
  const replay = await run(`set -eu
    test -z "$(git status --porcelain)"
    git apply --check "$HB_INPUT_2"
    git apply "$HB_INPUT_2"
    grep -q 'sample record' "lib/data file.txt"`,
    [inputs[1], { name: "edit.patch", data: batch.file }], undefined, 1);
  assert.equal(replay.exitCode, 0, replay.stderr);
  const invalid = await run("echo ran", inputs, undefined, 1);
  assert.notEqual(invalid.exitCode, 0);
  assert.match(invalid.stderr, /ZIP/);
  assert.equal(invalid.stdout, "");
});

test("Docker Bash can change directories and still use scoped inputs and outputs", {
  timeout: 80_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none",
  }));
  const execute = parameters => tools.execute("sandbox_bash", parameters,
    { ...scope, signal: AbortSignal.timeout(35_000) });
  const misplaced = await execute({
    intermediate_filename: "computed value.txt",
    code: 'mkdir -p project/output && cd project && echo misplaced > "output/computed value.txt"',
  });
  const receipt = JSON.parse(misplaced.content);
  assert.equal(receipt.status, "output_unavailable");
  assert.ok(receipt.next.includes("$HB_OUTPUT_DIR"));
  assert.equal(misplaced.artifact, undefined);
  const result = await execute({
    artifact_ids: [input, generated.id], intermediate_filename: receipt.expectedFilename,
    code: [
      "set -eu",
      'mkdir "$TMPDIR/project" && cd "$TMPDIR/project"',
      'test "$HB_INPUT_2" = /work/inputs/2-batch.dat && test -s "$HB_INPUT_2"',
      'test -z "${HB_INPUT_3-}"',
      'cp "$HB_INPUT_1" "$HB_OUTPUT_DIR/computed value.txt"',
    ].join("\n"),
  });
  assert.equal(result.artifact?.intermediate, true, result.content);
  assert.deepEqual(Buffer.from(result.artifact.bytes), csv);
  const clean = await execute({ code: 'test -z "${HB_INPUT_1-}${HB_INPUT_2-}" && test ! -e "$TMPDIR/project"' });
  assert.equal(JSON.parse(clean.content).exitCode, 0, clean.content);
});

test("Docker scripts can stage code in private, non-executable /tmp storage", {
  timeout: 55_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none",
  }));
  const run = async (name, code) => JSON.parse((await tools.execute(name, { code },
    { ...scope, signal: AbortSignal.timeout(25_000) })).content);
  const write = await run("sandbox_bash", [
    "set -eu",
    "echo 'print(42)' >/tmp/solution.py",
    "python3 /tmp/solution.py",
  ].join("\n"));
  assert.equal(write.exitCode, 0, write.stderr);
  assert.equal(write.stdout.trim(), "42");
  const check = await run("sandbox_python", [
    "import os, pathlib",
    "assert not pathlib.Path('/tmp/solution.py').exists()",
    "assert os.statvfs('/').f_flag & os.ST_RDONLY",
    "flags = os.ST_NOEXEC | os.ST_NOSUID | os.ST_NODEV",
    "info = os.statvfs('/tmp')",
    "assert info.f_flag & flags == flags and info.f_blocks * info.f_frsize <= 16 * 1024**2",
    "pathlib.Path('/tmp/result').write_text('ok')",
  ].join("\n"));
  assert.equal(check.exitCode, 0, check.stderr);
});

test("default bridge mode adds a network interface while preserving sandbox isolation", {
  timeout: 45_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND,
  }));
  const result = await tools.execute("sandbox_python", { code: [
    "import os, socket",
    "assert os.geteuid() == 10001",
    "assert os.statvfs('/').f_flag & os.ST_RDONLY",
    "assert 'DEEPSEEK_API_KEY' not in os.environ and 'HYPERBOT_API_TOKEN' not in os.environ",
    "assert any(name != 'lo' for _, name in socket.if_nameindex())",
    "print('connected')",
  ].join("\n") }, { ...scope, signal: AbortSignal.timeout(35_000) });
  assert.equal(JSON.parse(result.content).stdout.trim(), "connected", result.content);
});

test("the Bash image provides curl for staged files and reports network failures in offline mode", {
  timeout: 45_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none",
  }));
  const execute = async code => JSON.parse((await tools.execute("sandbox_bash", {
    code, artifact_ids: [input],
  }, { ...scope, signal: AbortSignal.timeout(35_000) })).content);
  const local = await execute('curl --silent --show-error "file://$PWD/inputs/1-values.csv"');
  assert.equal(local.exitCode, 0, local.stderr);
  assert.equal(local.stdout, csv.toString());
  const remote = await execute("set -o pipefail\ncurl -sS --max-time 2 http://192.0.2.1/ | head -c 100");
  assert.equal(remote.exitCode, 7, remote.stderr);
  assert.match(remote.stderr, /curl: \(7\)/);
});

test("Docker failures identify the failing stage without disclosing task or host data", async t => {
  const dir = await testDirectory(t, "sandbox-stages-");
  const cli = join(dir, "docker");
  await writeFile(cli, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
step=$(cat mode)
echo "$1" >> calls
echo "private-host-error" >&2
case "$1" in
  image)
    [ "$step" != inspect ] || exit 1
    [ "$step" != malformed ] || { echo private-image; exit 0; }
    echo 'sha256:${"b".repeat(64)}' ;;
  create) [ "$step" != create ] ;;
  start)
    cat >/dev/null
    [ "$step" != start ] || exit 1
    [ "$step" != timeout ] || exec sleep 4
    [ "$step" != overflow ] || { head -c 512000 /dev/zero; exit 0; }
    echo private-receipt ;;
  rm) exit 0 ;;
esac
`, { mode: 0o700 });
  const tools = await provider(t, dockerPythonSandboxPlugin({ cli }));
  const nativeTimeout = AbortSignal.timeout;
  let expire = false;
  t.mock.method(AbortSignal, "timeout", ms => nativeTimeout(expire && ms === 100_000 ? 30 : ms));
  for (const [mode, stage, reason] of [
    ["inspect", "inspect", "command_failed"], ["malformed", "inspect", "invalid_image"],
    ["create", "create", "command_failed"], ["start", "start", "command_failed"],
    ["broken", "receipt", "invalid_receipt"], ["overflow", "receipt", "size_limit"],
    ["timeout", "start", "timeout"],
  ]) {
    expire = mode === "timeout";
    await writeFile(join(dir, "mode"), mode);
    await writeFile(join(dir, "calls"), "");
    const { content } = await tools.execute("sandbox_bash", {
      code: "echo private-code", artifact_ids: [input],
    }, { ...scope, signal: AbortSignal.timeout(10_000) });
    const data = JSON.parse(content);
    assert.equal(data.status, "sandbox_unavailable");
    assert.equal(data.exitCode, undefined);
    assert.match(data.next, /sandbox/);
    assert.doesNotMatch(content, /private-|values.csv|sha256/);
    const elapsedMs = data.docker?.elapsedMs;
    assert.deepEqual(data.docker, { stage, reason, elapsedMs });
    assert(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
    const calls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
    if (expire) {
      assert.equal(calls.at(-1), "rm");
      continue;
    }
    assert.deepEqual(calls, stage === "inspect" ? ["image"]
      : stage === "create" ? ["image", "create", "rm"] : ["image", "create", "start", "rm"]);
  }
  expire = false;
  await assert.rejects(tools.execute("sandbox_python", { code: "pass" },
    { ...scope, signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  const absent = await provider(t, dockerPythonSandboxPlugin({ cli: join(dir, "missing") }));
  const missing = await absent.execute("sandbox_python", { code: "pass" }, { ...scope, signal: AbortSignal.timeout(10_000) });
  assert.equal(JSON.parse(missing.content).docker.reason, "missing_cli");
});

test("the Docker package mirror is selected by the host", async () => {
  const { dockerPythonRunner } = await import("../../packages/sandbox/dist/docker.js");
  await assert.rejects(dockerPythonRunner({ packageMirror: "https://example.org" }), /PACKAGE_MIRROR/);
  const local = await dockerPythonRunner({ network: "none", packageMirror: "cn" });
  assert.equal(local.supportsNetwork, false);
  assert.notEqual(local.id, (await dockerPythonRunner({ network: "none" })).id);
  assert.equal((await dockerPythonRunner({ image: "custom" })).supportsDeveloperTools, false);
});

test("Docker Bash can use Git and install local JS packages offline in a fresh workspace", {
  timeout: 60_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none", packageMirror: "cn",
  }));
  const run = async code => {
    const { content } = await tools.execute("sandbox_bash", { code }, { ...scope, signal: AbortSignal.timeout(30_000) });
    const data = JSON.parse(content);
    assert.equal(data.exitCode, 0, content);
    return data.stdout;
  };
  const stdout = await run(`set -eu
    test "$(ls /sys/class/net)" = lo
    git init -q .
    echo original > tracked.txt
    git add tracked.txt
    echo edited > tracked.txt
    git diff -- tracked.txt | grep -q '^+edited'
    git init -q repo
    git clone -q repo copy
    mkdir dep
    echo '{"name":"example","version":"1.0.0"}' > dep/package.json
    echo 'module.exports = 42' > dep/index.js
    echo '{}' > package.json
    npm install --offline --ignore-scripts ./dep
    node -e "console.log(require('example'))"
    npm config get registry
    pnpm --version
    echo "$PIP_INDEX_URL"`);
  assert.match(stdout, /42/);
  assert.match(stdout, /registry\.npmmirror\.com/);
  assert.match(stdout, /pypi\.tuna\.tsinghua\.edu\.cn/);
  await run("test ! -e repo && test ! -e node_modules");
});

test("the Bot can request Debian tools and Python wheels for offline calculations", {
  timeout: 240_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const receipts = new Map();
  const state = storageWithHistory(runId => receipts.get(runId) ?? []);
  const host = await activatePlugins([state, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none",
  }), sandboxToolsPlugin({ defaultReadTools: true })]);
  t.after(() => host.close());
  const scoped = host.collect(toolServices.scoped)[0].value;
  const offers = scoped.definitions(scope);
  const execute = async (name, parameters, runId = scope.runId) => {
    const offer = offers.find(tool => tool.definition.name === name);
    const { content } = await scoped.execute(offer, parameters, {
      ...scope, runId, signal: AbortSignal.timeout(145_000),
    });
    const result = JSON.parse(content);
    if (result.status === "sandbox_unavailable") assert.fail(JSON.stringify(result.docker ?? result.status));
    if (parameters.packages) receipts.set(runId, [content, ...(receipts.get(runId) ?? [])]);
    return result;
  };
  const packages = { apt: ["tree"], pip: ["six==1.17.0"] };
  const tools = await execute("sandbox_bash", { packages, artifact_ids: [input],
    code: 'set -eu\nfor tool in jq rg unzip zip sqlite3 file pdftotext; do command -v "$tool" >/dev/null; done\ntree -i inputs' });
  assert.equal(tools.exitCode, 0, tools.stderr);
  assert.match(tools.stdout, /1-values.csv/);
  const python = await execute("sandbox_python", { code:
    'import os, six\nassert set(os.listdir("/sys/class/net")) == {"lo"}\nprint(six.__version__)' });
  assert.equal(python.exitCode, 0, python.stderr);
  assert.equal(python.stdout.trim(), "1.17.0");
  const invalid = await execute("sandbox_bash", { packages: { apt: ["tree; exit 0"] }, code: "echo ran" });
  assert.equal(invalid.status, "invalid_packages");
  const missing = await execute("sandbox_bash", { packages: { apt: ["hyperbot-no-such-fixture-package"] }, code: "echo ran" });
  assert.equal(missing.status, "package_install_failed");
  assert.match(missing.stderr, /hyperbot-no-such-fixture-package/);
  assert.equal(missing.stdout, "");
  const recovered = await execute("sandbox_python", { code: "import six; print(six.__version__)" });
  assert.equal(recovered.stdout.trim(), "1.17.0");
  const fresh = await execute("sandbox_bash", { code: "command -v tree" }, "fresh-run");
  assert.notEqual(fresh.exitCode, 0);
});

test("intermediate artifacts stay within the task through delivery and lookup", async t => {
  const { Store } = await import("../../packages/persistence/dist/store.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  const run = name => store.enqueue(store.createBot(name, "Check the file").id, null, "task", crypto.randomUUID()).run;
  const mine = run("Scout"), other = run("Review");
  const id = crypto.randomUUID();
  store.tools.registerArtifact({ id, runId: mine.id, name: "crop.png", mediaType: "image/png", size: 9,
    createdAt: new Date().toISOString(), intermediate: true });
  assert.equal(store.tools.artifacts(mine.id, true, true)[0].id, id);
  assert.deepEqual(store.tools.artifacts(other.id, true, true), []);
  assert.deepEqual(store.tools.artifacts(mine.id, true), []);
  assert.equal(store.tools.artifact(id), undefined);
  assert.equal(store.tools.publishArtifact(id), false);
});

test("a real sandbox returns a large private photo and reports the decoded limit for an oversized PNG", {
  timeout: 100_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({ cli: process.env.HYPERBOT_DOCKER_COMMAND }));
  const run = async n => tools.execute("sandbox_python_file", { filename: "crop.png", code: [
    "import os, struct, zlib",
    "from pathlib import Path",
    "n = " + n,
    "def chunk(tag, data):",
    "    return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag+data))",
    "pixels = b''.join(b'\\x00' + os.urandom(3*n) for _ in range(n))",
    "header = struct.pack('>IIBBBBB', n, n, 8, 2, 0, 0, 0)",
    "Path('output/crop.png').write_bytes(bytes.fromhex('89504e470d0a1a0a') + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b''))",
  ].join("\n") }, { ...scope, signal: AbortSignal.timeout(40_000) });
  const image = await run(750);
  assert.ok(image.artifact, image.content);
  assert.equal(image.artifact.mediaType, "image/png");
  assert.equal(image.artifact.intermediate, true);
  assert(image.artifact.bytes.byteLength > 1024*1024);
  const large = await run(1750);
  assert.equal(large.artifact, undefined);
  const receipt = JSON.parse(large.content);
  assert.equal(receipt.status, "output_too_large");
  assert.equal(receipt.limit_bytes, 8*1024*1024);
  assert(receipt.size_bytes > receipt.limit_bytes);
});

test("pip-only runners keep package reuse on Python calls and expose per-tool deadlines", async t => {
  const scope = { runId: "run", signal: t.signal };
  const calls = [], receipts = [];
  const host = await activatePlugins([
    storageWithHistory(id => id === scope.runId ? receipts : []),
    { id: "pip-only", version: "1", provides: [sandboxRunnerService], activate(host) {
      host.provide(sandboxRunnerService, {
        id: "pip-only", supportsBash: true, supportsPackages: "pip",
        toolTimeoutMs: { python: 60_000, bash: 48_000, packages: 120_000 },
        async run(request) {
          calls.push(request);
          return { status: request.code === "slow" ? "timed_out" : "completed", exitCode: 0, stdout: "", stderr: "" };
        },
      });
    } },
    sandboxToolsPlugin({ defaultReadTools: true }),
  ]);
  t.after(() => host.close());
  const [{ value: scoped }] = host.collect(toolServices.scoped);
  const [{ value: files }] = host.collect(toolServices.registered);
  const [python, bash] = scoped.definitions(scope);
  const [file] = files.definitions();
  for (const tool of [python.definition, file]) {
    assert.deepEqual(Object.keys(tool.parameters.properties.packages.properties), ["pip"]);
    assert.doesNotMatch(tool.parameters.properties.packages.description, /apt|Debian/);
  }
  assert.equal(bash.definition.parameters.properties.packages, undefined);
  const timeout = (tool, args = {}, id = scope.runId) => scoped.timeoutMs(tool.definition.name, args, id);
  const packages = { pip: ["six==1.17.0"] };
  assert.equal(timeout(python), 60_000);
  assert.equal(timeout(python, { packages }), 120_000);
  assert.equal(timeout(bash), 48_000);
  for (const [offer, requested] of [[python, { apt: ["tree"] }], [python, { apt: [] }], [bash, packages]]) {
    const reply = await scoped.execute(offer, { code: "ok", packages: requested }, scope);
    assert.equal(JSON.parse(reply.content).status, "invalid_packages");
  }
  assert.equal(calls.length, 0);
  const slow = await scoped.execute(python, { code: "slow", packages }, scope);
  assert.equal(JSON.parse(slow.content).installedPackages, undefined);
  const ok = await scoped.execute(python, { code: "ok", packages }, scope);
  receipts.push(ok.content);
  assert.equal(timeout(python), 120_000);
  assert.equal(timeout(python, {}, "other"), 60_000);
  assert.equal(timeout(bash), 48_000);
  assert.equal(files.timeoutMs(file.name, {}, scope.runId), 120_000);
  await scoped.execute(bash, { code: "ok" }, scope);
  assert.equal(calls.at(-1).packages, undefined);
  await files.execute(file.name, { code: "ok", filename: "result.txt" }, scope);
  assert.deepEqual(calls.at(-1).packages, { apt: [], ...packages });
  receipts.unshift(JSON.stringify({ status: "timed_out", installedPackages: { pip: ["slow"] } }));
  receipts.unshift(JSON.stringify({ installedPackages: { apt: ["tree"], pip: ["other"] } }));
  await scoped.execute(python, { code: "ok" }, scope);
  assert.deepEqual(calls.at(-1).packages, { apt: [], ...packages });
});

test("sandbox rejects invalid tool deadlines before accepting tasks", async t => {
  for (const python of [0, -1, 0.1, Infinity, 2 ** 31]) {
    await assert.rejects(provider(t, {
      id: "invalid-timeout", version: "1", provides: [sandboxRunnerService],
      activate(host) { host.provide(sandboxRunnerService, { id: "invalid-timeout", toolTimeoutMs: { python } }); },
    }), /timeout/i);
  }
});

test("Docker keeps the conclusion of long commands and marks skipped output", {
  timeout: 60_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({ network: "none", cli: process.env.HYPERBOT_DOCKER_COMMAND }));
  const run = async code => JSON.parse((await tools.execute("sandbox_bash", { code },
    { ...scope, signal: AbortSignal.timeout(28_000) })).content);
  const output = await run("printf '%06000dEND' 0; printf '%03000dLAST' 0 >&2; exit 1");
  assert.equal(output.exitCode, 1);
  assert.equal(output.stdout, "0".repeat(6000) + "END");
  assert.equal(output.stderr, "0".repeat(3000) + "LAST");
  const long = await run("printf 'BEGIN%020000dEND' 0; printf 'ERROR%010000dLAST' 0 >&2");
  assert.equal(long.exitCode, 0);
  assert.match(long.stdout, /^BEGIN0+\n\[\.\.\. 4008 bytes omitted \.\.\.\]\n0+END$/);
  assert.match(long.stderr, /^ERROR0+\n\[\.\.\. 4009 bytes omitted \.\.\.\]\n0+LAST$/);
});

test("concurrent package requests share only build work and respect independent cancellation", {
  timeout: 15_000,
}, async t => {
  const { dockerPythonRunner } = await import("../../packages/sandbox/dist/docker.js");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const dir = await testDirectory(t, "sandbox-packages-");
  const cli = join(dir, "docker");
  const log = async () => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
  await writeFile(join(dir, "calls"), "");
  await writeFile(cli, `#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$1" in
  image)
    if [ "$2" = tag ]; then exit 0; fi
    case "$5" in
      hyperbot-sandbox-deps:*) test -e "$5" ;;
      *) echo base >> calls ;;
    esac
    echo sha256:${"b".repeat(64)} ;;
  build)
    cat > "$4.recipe"
    echo build >> calls
    while [ ! -f release ]; do sleep 0.02; done
    if [ -e failed ]; then exit 1; fi
    touch "$4" ;;
  create) echo create >> calls ;;
  start) cat >/dev/null; echo '{"status":"completed","stdout":"","stderr":"","exitCode":0}' ;;
  rm) exit 0 ;;
esac
`, { mode: 0o700 });
  const runner = await dockerPythonRunner({ cli, network: "none" });
  const run = (pip, signal = t.signal) => runner.run({ packages: { apt: [], pip }, code: "pass", inputs: [] }, signal);
  const a = new AbortController();
  const first = run(["six", "attrs", "six"], a.signal);
  const second = run(["attrs", "six"]);
  const third = run(["attrs"]);
  try {
    while ((await log()).filter(x => x === "base").length < 3 || (await log()).filter(x => x === "build").length < 2) {
      await sleep(20, undefined, { signal: t.signal });
    }
    a.abort();
    await assert.rejects(first, { name: "AbortError" });
  } finally { await writeFile(join(dir, "release"), ""); }
  for (const result of await Promise.all([second, third])) assert.equal(result.exitCode, 0);
  assert.equal((await run(["six", "attrs"])).exitCode, 0);
  assert.equal((await log()).filter(x => x === "build").length, 2);
  assert.equal((await log()).filter(x => x === "create").length, 3);
  await writeFile(join(dir, "failed"), "");
  assert.equal((await run(["pillow"])).status, "package_install_failed");
  await (await import("node:fs/promises")).unlink(join(dir, "failed"));
  assert.equal((await run(["pillow"])).exitCode, 0);
  assert.equal((await log()).filter(x => x === "build").length, 4);
});

test("task Bash reuses one checkout and local install while isolating inputs, outputs and subsequent tasks", {
  timeout: 175_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const { dockerPythonRunner } = await import("../../packages/sandbox/dist/docker.js");
  const runner = await dockerPythonRunner({ cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none" });
  t.after(() => runner.closeWorkspaces());
  const pack = await runner.run({ language: "bash", inputs: [], output: "project.zip", code: `python3 - <<'PY'
from zipfile import ZipFile
with ZipFile("output/project.zip", "w") as archive:
    archive.writestr("lib.txt", "original")
    archive.writestr("package.json", "{}")
    archive.writestr("dep/package.json", '{"name":"example","version":"1.0.0"}')
    archive.writestr("dep/index.js", "module.exports = 42")
PY` }, t.signal);
  assert.ok(pack.file);
  const run = (code, runId = "one", id = "archive", signal = t.signal) => runner.run({
    language: "bash", workspaceZip: 1, inputs: [{ name: "source.zip", data: pack.file }],
    taskWorkspace: { runId, attempt: 1, artifactIds: [id], active: () => true }, code: "set -eu\n" + code, output: "draft.txt",
  }, signal);
  const first = await run(`
    test "$HB_WORKSPACE" = created
    export PREVIOUS_CALL=1
    echo 'value = 1' > stamp.py
    python3 -c 'import os; os.utime("stamp.py", (1680200000,)*2); import stamp; assert stamp.value == 1'
    npm install --offline --ignore-scripts ./dep
    echo edited > lib.txt
    echo first > "$HB_OUTPUT_DIR/draft.txt"
    echo saved > "$HOME/marker"
    echo damaged > "$HB_INPUT_1"`);
  assert.equal(first.exitCode, 0, first.stderr);
  assert.equal(first.workspace, "created");
  assert.ok(first.file);
  const second = await run(`
    test "$HB_WORKSPACE" = resumed
    test -z "\${PREVIOUS_CALL-}"
    test -f "$HOME/marker"
    echo 'value = 2' > stamp.py
    python3 -c 'import os; os.utime("stamp.py", (1680200000,)*2); import stamp; assert stamp.value == 2'
    test ! -f "$HB_OUTPUT_DIR/draft.txt"
    unzip -tq "$HB_INPUT_1"
    node -e "if (require('example') !== 42) process.exit(1)"
    git diff -- lib.txt | grep -q '^+edited'
    rm -rf "$HB_OUTPUT_DIR"
    ln -s "$HOME" "$HB_OUTPUT_DIR"`);
  assert.equal(second.exitCode, 0, second.stderr);
  assert.equal(second.workspace, "resumed");
  assert.equal(second.file, undefined);
  const third = await run('test ! -L "$HB_OUTPUT_DIR" && test -f "$HOME/marker" && echo new > "$HB_OUTPUT_DIR/draft.txt"');
  assert.equal(Buffer.from(third.file, "base64").toString(), "new\n");
  const clean = 'test ! -e node_modules && test ! -e "$HOME/marker" && grep -q original lib.txt';
  const reset = await run(clean, "one", "replacement");
  assert.equal(reset.exitCode, 0, reset.stderr);
  assert.equal(reset.workspace, "created");
  const stop = new AbortController();
  const running = run("sleep 60", "one", "replacement", stop.signal);
  setTimeout(() => stop.abort(), 1500).unref();
  await assert.rejects(running, { name: "AbortError" });
  const fresh = await run(clean, "two");
  assert.equal(fresh.exitCode, 0, fresh.stderr);
  assert.equal(fresh.workspace, "created");
  const background = await run("sleep 40 &", "two");
  assert.equal(background.workspace, "discarded");
});

test("the task workspace has a bounded lifetime and can never be joined across tasks", async t => {
  const { Workspaces } = await import("../../packages/sandbox/dist/workspaces.js");
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const removed = [];
  const pool = new Workspaces(async name => { removed.push(name); });
  let active = true;
  const use = (runId, key = "a", fn = async () => ({ status: "completed", workspace: "created" })) =>
    pool.execute({ runId, artifactIds: [], active: () => active }, key, t.signal, fn);
  assert.equal((await use("one")).workspace, "created");
  assert.equal((await use("two")).workspace, "created");
  assert.equal((await use("one")).workspace, "resumed");
  assert.equal((await use("one", "b")).workspace, "created");
  assert.equal(removed.length, 1);
  const gate = Promise.withResolvers();
  const running = use("two", "a", () => gate.promise);
  const queued = use("two");
  gate.resolve({ status: "timed_out" });
  assert.equal((await running).workspace, "discarded");
  assert.equal((await queued).workspace, "created");
  assert.equal(removed.length, 2);
  t.mock.timers.tick(305_000);
  assert.equal(removed.length, 4);
  assert.equal((await use("one")).workspace, "created");
  active = false;
  t.mock.timers.tick(5_000);
  await assert.rejects(use("one"), /Inactive/);
  assert.equal(new Set(removed).size, 5);
  active = true;
  await use("one");
  await pool.close();
  assert.equal(removed.length, 6);
  await assert.rejects(use("one"), /Inactive/);
});

test("task Bash rechecks authorization on each call and never accepts a caller's workspace ID", async t => {
  const calls = [];
  const tools = await provider(t, {
    id: "task-bash-fixture", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "fixture", supportsBash: true, supportsZipWorkspace: true, supportsTaskWorkspace: true,
        async run(request) {
          calls.push(request.taskWorkspace);
          return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
        },
      });
    },
  });
  const bash = tools.definitions(scope).find(tool => tool.name === "sandbox_bash");
  assert.match(bash.description, /workspace=task on each call/);
  assert.match(bash.parameters.properties.artifact_ids.description, /Repeat artifact_ids on every fresh call/);
  const run = async (name, workspace, ids, runId = "run") => JSON.parse((await tools.execute(name,
    { code: "true", workspace, artifact_ids: ids }, { runId, signal: t.signal })).content);
  assert.equal((await run("sandbox_python", "task", [])).status, "invalid_workspace");
  assert.equal((await run("sandbox_bash", "some-other-id", [])).status, "invalid_workspace");
  assert.equal((await run("sandbox_bash", "task", [input])).status, "completed");
  assert.equal((await run("sandbox_bash", "task", [input], "other")).status, "input_unavailable_or_too_large");
  assert.equal((await run("sandbox_bash", "task", ["unknown"])).status, "input_unavailable_or_too_large");
  assert.equal((await run("sandbox_bash", "fresh", [])).status, "completed");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].artifactIds, [input]);
  assert.equal(calls[0].runId, "run");
  assert.equal(calls[1], undefined);
  const zipped = { code: "true", workspace_zip: 1, artifact_ids: [input] };
  await tools.execute("sandbox_bash", zipped, { ...scope, signal: t.signal });
  await tools.execute("sandbox_bash", { ...zipped, workspace: "fresh" }, { ...scope, signal: t.signal });
  assert.equal(calls[2].attempt, 1);
  assert.equal(calls[3], undefined);
});

test("the built-in Bash profile resumes omitted inputs only after authorizing them again", async t => {
  let allowed = true, attempt = 1;
  const uploads = [{ id: input, name: "items.zip", size: csv.length }];
  const calls = [];
  const host = await activatePlugins([{
    ...storage,
    activate(host) {
      host.provide(persistenceServices.store, {
        getRun: () => ({ attempt }), canExecute: () => true,
        authorizedInputArtifacts: () => allowed ? uploads : [],
        tools: { artifacts: () => [], readContent: () => csv },
      });
      host.provide(persistenceServices.artifacts, {});
    },
  }, {
    id: "workspace-selection", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "fixture", supportsBash: true, supportsZipWorkspace: true, supportsTaskWorkspace: true,
        workspaceSelection: (id, number) => id === scope.runId && number === 1
          ? { artifactIds: [input], workspaceZip: 1 } : undefined,
        async run(request) {
          calls.push(request);
          if (request.code === "bad path") return { status: "completed", exitCode: 1, stdout: "",
            stderr: "FileNotFoundError: inputs/items.csv", workspace: "resumed" };
          return { status: "completed", exitCode: 0, stdout: "", stderr: "", workspace: "resumed" };
        },
      });
    },
  }, sandboxToolsPlugin({ taskBash: true })]);
  t.after(() => host.close());
  const tools = host.collect(toolServices.registered)[0].value;
  const run = async (params = {}) => JSON.parse((await tools.execute("sandbox_bash",
    { code: "true", ...params }, { ...scope, signal: t.signal })).content);
  assert.equal((await run()).status, "completed");
  assert.equal(calls[0].workspaceZip, 1);
  assert.deepEqual(calls[0].taskWorkspace.artifactIds, [input]);
  assert.equal(calls[0].inputs[0].data, csv.toString("base64"));
  allowed = false;
  assert.equal((await run()).status, "input_unavailable_or_too_large");
  assert.equal(calls.length, 1);
  await run({ artifact_ids: [] });
  assert.equal(calls[1].workspaceZip, undefined);
  assert.deepEqual(calls[1].inputs, []);
  await run({ workspace: "fresh" });
  assert.equal(calls[2].taskWorkspace, undefined);
  assert.deepEqual(calls[2].inputs, []);
  attempt++;
  assert.equal(calls[0].taskWorkspace.active(), false);
  await run();
  assert.equal(calls[3].taskWorkspace.attempt, 2);
  assert.deepEqual(calls[3].inputs, []);
  allowed = true;
  assert.match((await run({ code: "bad path" })).next, /No inputs were staged/);
  assert.match((await run({ code: "bad path", artifact_ids: [input] })).next, /numbered filenames/);
  const open = (fields = {}) => run({ workspace_zip: 1, ...fields });
  assert.equal((await open()).status, "completed");
  assert.deepEqual(calls.at(-1).taskWorkspace.artifactIds, [input]);
  assert.equal(calls.at(-1).workspaceZip, 1);
  const before = calls.length;
  assert.equal((await open({ artifact_ids: [] })).status, "invalid_workspace");
  assert.equal((await open({ workspace: "fresh" })).status, "invalid_workspace");
  assert.equal((await open({ workspace_zip: 2 })).status, "invalid_workspace");
  uploads[0].name = "notes.txt";
  assert.equal((await open()).status, "invalid_workspace");
  uploads[0].name = "items.zip";
  uploads.push({ ...uploads[0], id: "second" });
  assert.equal((await open()).status, "invalid_workspace");
  allowed = false;
  assert.equal((await open()).status, "invalid_workspace");
  assert.equal(calls.length, before);
});

test("Python workspace selection checks current authorization independently of Bash", async t => {
  let allowed = true, attempt = 1;
  const calls = [];
  const host = await activatePlugins([{
    ...storage,
    activate(host) {
      host.provide(persistenceServices.store, {
        getRun: () => ({ attempt }), canExecute: () => true,
        authorizedInputArtifacts: () => allowed ? [{ id: input, name: "items.csv", size: csv.length }] : [],
        tools: { artifacts: () => [], readContent: () => csv },
      });
      host.provide(persistenceServices.artifacts, {});
    },
  }, {
    id: "python-selection", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "fixture", supportsPythonWorkspace: true, ephemeralWorkspace: true,
        workspaceSelection: (id, number, language) => {
          assert.equal(language, "python");
          return id === scope.runId && number === 1 ? { artifactIds: [input] } : undefined;
        },
        async run(request) {
          calls.push(request);
          if (request.code === "bad path") return { status: "completed", exitCode: 1, stdout: "",
            stderr: "FileNotFoundError: inputs/items.csv", workspace: "resumed" };
          return { status: "completed", exitCode: 0, stdout: "", stderr: "", workspace: "resumed" };
        },
      });
    },
  }, sandboxToolsPlugin({ taskPython: true })]);
  t.after(() => host.close());
  const tools = host.collect(toolServices.registered)[0].value;
  for (const def of tools.definitions(scope)) {
    assert.deepEqual(def.parameters.properties.workspace.enum, ["task", "fresh"]);
    assert.equal(def.parameters.properties.workspace_zip, undefined);
    assert.doesNotMatch(def.description, /starts in a fresh workspace/);
    assert.match(def.parameters.properties.artifact_ids.description, /inputs\/1-\*/);
  }
  const run = async (params = {}, name = "sandbox_python") => JSON.parse((await tools.execute(name,
    { code: "pass", ...params }, { ...scope, signal: t.signal })).content);
  assert.equal((await run()).status, "completed");
  assert.deepEqual(calls[0].taskWorkspace.artifactIds, [input]);
  assert.equal(calls[0].inputs[0].data, csv.toString("base64"));
  assert.equal((await run({ workspace_zip: 1 })).status, "invalid_workspace");
  assert.equal((await run({ workspace: "foreign" })).status, "invalid_workspace");
  allowed = false;
  assert.equal((await run()).status, "input_unavailable_or_too_large");
  assert.equal((await run({ filename: "file.csv" }, "sandbox_python_file")).status, "input_unavailable_or_too_large");
  assert.equal(calls.length, 1);
  await run({ artifact_ids: [] });
  assert.deepEqual(calls[1].taskWorkspace.artifactIds, []);
  await run({ workspace: "fresh" });
  assert.equal(calls[2].taskWorkspace, undefined);
  assert.deepEqual(calls[2].inputs, []);
  attempt++;
  assert.equal(calls[0].taskWorkspace.active(), false);
  await run();
  assert.equal(calls[3].taskWorkspace.attempt, 2);
  assert.deepEqual(calls[3].inputs, []);
  allowed = true;
  assert.match((await run({ code: "bad path" })).next, /No inputs were staged/);
  assert.match((await run({ code: "bad path", artifact_ids: [input] })).next, /numbered filenames/);
});

test("Docker Python keeps only task files, resets staging and isolates Bash, fresh calls and attempts", {
  timeout: 175_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const { dockerPythonRunner } = await import("../../packages/sandbox/dist/docker.js");
  const runner = await dockerPythonRunner({ cli: process.env.HYPERBOT_DOCKER_COMMAND, network: "none" });
  t.after(() => runner.closeWorkspaces());
  const taskWorkspace = { runId: "test", attempt: 1, artifactIds: [input], active: () => true };
  const staged = [{ name: "1-values.csv", data: csv.toString("base64") }];
  const run = (code, options = {}) => runner.run({
    taskWorkspace, inputs: staged, output: "file.txt", code: "from pathlib import Path\n" + code, ...options,
  }, t.signal);
  const first = await run([
    "import os",
    "assert os.geteuid() != 0 and set(os.listdir('/sys/class/net')) <= {'lo'}",
    "import sys",
    "assert sys.dont_write_bytecode",
    "private_value = 10",
    "Path('cache').write_text('kept')",
    "assert Path(os.environ['HB_INPUT_1']).samefile('inputs/1-values.csv')",
    "Path('inputs/1-values.csv').write_text('changed')",
    "Path('output/file.txt').write_text('stale')",
    "Path('task.py').unlink()",
    "Path('task.py').symlink_to('cache')",
  ].join("\n"));
  assert.equal(first.workspace, "created");
  assert.equal(first.exitCode, 0);
  assert.equal(Buffer.from(first.file, "base64").toString(), "stale");
  const second = await run([
    "assert 'private_value' not in globals()",
    "assert Path('cache').read_text() == 'kept'",
    "assert not Path('output/file.txt').exists()",
    "import os",
    "print(Path(os.environ['HB_INPUT_1']).read_text(), end='')",
  ].join("\n"));
  assert.equal(second.workspace, "resumed");
  assert.equal(second.stdout, csv.toString());
  assert.equal(second.file, undefined);
  const mixed = await run([
    "import json, os",
    "paths = [Path(os.environ[f'HB_INPUT_{i}']) for i in (1, 2)]",
    "os.chdir('output')",
    "assert paths[0].name == '1-values.csv'",
    "print(json.loads(paths[1].read_text())[0]['untrustedPage']['text'])",
  ].join("\n"), { taskWorkspace: undefined, inputs: [...staged, { name: "2-web-pages.json",
    data: Buffer.from(JSON.stringify([{ untrustedPage: { text: "verified" } }])).toString("base64") }] });
  assert.equal(mixed.stdout.trim(), "verified");
  const empty = await run("import os; assert 'HB_INPUT_1' not in os.environ", { inputs: [], taskWorkspace: undefined });
  assert.equal(empty.exitCode, 0);
  const clean = "assert not Path('cache').exists()";
  const fresh = await run(clean, { taskWorkspace: undefined });
  assert.equal(fresh.exitCode, 0);
  assert.equal(fresh.workspace, undefined);
  const bash = await runner.run({ language: "bash", taskWorkspace, inputs: staged,
    code: "test ! -e cache && touch bash-only" }, t.signal);
  assert.equal(bash.exitCode, 0);
  assert.equal(bash.workspace, "created");
  const delivery = await run("assert not Path('bash-only').exists()\nPath('output/file.txt').write_text(Path('cache').read_text())");
  assert.equal(delivery.workspace, "resumed");
  assert.equal(Buffer.from(delivery.file, "base64").toString(), "kept");
  const retry = await run(clean, { taskWorkspace: { ...taskWorkspace, attempt: 2 } });
  assert.equal(retry.workspace, "created");
  assert.equal(retry.exitCode, 0);
});
