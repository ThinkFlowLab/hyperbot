import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("minimal setup propagates a failed Python setup and cleans its temporary directory", async t => {
  const directory = await mkdtemp(join(tmpdir(), "minimal-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "python3.12"), '#!/bin/sh\necho "venv fixture failed" >&2\nexit 19\n', { mode: 0o700 });
  const result = spawnSync(process.execPath, ["examples/try-minimal.mjs"], {
    encoding: "utf8", env: { ...process.env, TMPDIR: directory, PATH: directory },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /venv fixture failed/);
  assert(!result.stdout.includes("Verified a minimal Bot"));
  assert.deepEqual(await readdir(directory), ["python3.12"]);
});
