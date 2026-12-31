import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectLocalEnvironment } from "../../packages/sandbox/dist/local-environment.js";
import { runLocalBash } from "../../packages/sandbox/dist/index.js";
import { testDirectory } from "../support/process.mjs";

async function setup(t, program) {
  const home = await testDirectory(t, "sandbox-home-");
  const workspace = await testDirectory(t, "sandbox-project-");
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  const root = join(home, ".local", "share", "hyperbot", "shell-python");
  await mkdir(join(root, "commands"), { recursive: true });
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "python3.12"), "#!/bin/bash\n" + program, { mode: 0o700 });
  for (const name of ["python3", "python"]) await symlink("../bin/python3.12", join(root, "commands", name));
  const result = await runLocalBash({
    workspaceRoot: workspace, privateWorkspace: true, mode: "workspace-write",
    command: "true", signal: t.signal,
  });
  if (result.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  assert.equal(result.exitCode, 0, result.stderr);
  return { root, workspace };
}

test("a Python launcher must run the probe before the shell advertises it", async t => {
  const fixture = await setup(t, "echo 'xcode-select: failed /private/details' >&2; exit 1");
  if (!fixture) return;
  const env = await inspectLocalEnvironment(fixture.workspace, t.signal);
  assert.deepEqual(env.unusable, ["python", "python3"]);
  assert.equal(env.python.command, null);
  assert.equal(env.available.includes("python3"), false);
  assert.equal(JSON.stringify(env).includes("private/details"), false);
  assert.ok(env.available.includes("grep"));
});

test("Python startup and NumPy availability are independent; only runtime files are visible", async t => {
  const fixture = await setup(t, `[[ "$1" == -I && "$2" == -B && "$3" == -c ]] || exit 1
[[ "$4" == *numpy* ]] && exit 1
echo python-ready`);
  if (!fixture) return;
  const { root, workspace } = fixture;
  await writeFile(join(root, "..", "neighbor"), "private");
  const env = await inspectLocalEnvironment(workspace, t.signal);
  assert.equal(env.python.command, "python3");
  assert.equal(env.python.numpy, false);
  assert.ok(env.available.includes("python3"));
  const result = await runLocalBash({
    workspaceRoot: workspace, privateWorkspace: true, mode: "workspace-write", signal: t.signal,
    command: 'root=$(dirname "$(dirname "$(command -v python3)")"); test -x "$root/bin/python3.12" && ! touch "$root/probe" && ! cat "$root/../neighbor"',
  });
  assert.equal(result.exitCode, 0, result.stderr);
});

test("the installed local Python runs NumPy without importing checkout hooks during discovery", async t => {
  if (!existsSync(join(homedir(), ".local", "share", "hyperbot", "shell-python"))) {
    return t.skip("Dedicated runtime not installed");
  }
  const workspace = await testDirectory(t, "sandbox-checked-python-");
  await writeFile(join(workspace, "numpy.py"), "raise RuntimeError('workspace NumPy was imported')");
  await writeFile(join(workspace, "sitecustomize.py"), "raise RuntimeError('sitecustomize was imported')");
  const result = await runLocalBash({
    workspaceRoot: workspace, privateWorkspace: true, mode: "read-only", signal: t.signal,
    command: "command -v python3",
  });
  if (result.status === "sandbox_unavailable") return t.skip("Private shell unavailable");
  assert.ok(result.stdout.trim().endsWith("/commands/python3"), result.stderr || result.stdout);
  const inventory = await inspectLocalEnvironment(workspace, t.signal);
  assert.deepEqual(inventory.python, { command: "python3", numpy: true });
  const clean = await testDirectory(t, "sandbox-numpy-");
  await writeFile(join(clean, "compute.py"), "import numpy as np\nprint(np.arange(16).sum())");
  const run = await runLocalBash({
    workspaceRoot: clean, privateWorkspace: true, mode: "workspace-write", signal: t.signal,
    command: "python3 compute.py",
  });
  assert.equal(run.exitCode, 0, run.stderr);
  assert.equal(run.stdout.trim(), "120");
});
