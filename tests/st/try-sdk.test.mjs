import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { testDirectory } from "../support/process.mjs";

test("SDK rehearsal prompts before download and defaults to denial without a decision", { timeout: 120_000 }, async t => {
  const output = await testDirectory(t, "sdk-output-");
  const file = join(output, "handover.md");
  async function rehearse(input) {
    const attempt = promisify(execFile)(process.execPath, ["examples/try-sdk.mjs", output], {
      env: { ...process.env, TMPDIR: output, HYPERBOT_DB: join(output, "unrelated.sqlite"),
        HYPERBOT_MODEL_URL: "https://example.invalid", HYPERBOT_PROFILE: "invalid" },
    });
    if (input.startsWith("SIG")) {
      attempt.child.stdout.on("data", chunk => {
        if (chunk.includes("Type approve")) attempt.child.kill(input);
      });
    } else attempt.child.stdin.end(input);
    const { stdout } = await attempt;
    assert.match(stdout, /Local fixture reply: Kestrel[\s\S]*Requested write .*handover.md[\s\S]*Type approve/);
    return stdout;
  }
  assert.match(await rehearse("approve\n"), /Verified download handover.md/);
  assert.equal(await readFile(file, "utf8"), "# Handover\nReady for review.");
  await assert.rejects(promisify(execFile)(process.execPath, [
    join(process.cwd(), "examples/try-minimal.mjs"), "--sdk",
  ], { cwd: output, env: { PATH: output } }), /Move handover.md aside/);
  assert.equal(await readFile(file, "utf8"), "# Handover\nReady for review.");
  await unlink(file);
  assert.match(await rehearse(""), /The write was denied/);
  await assert.rejects(rehearse("SIGINT"), { code: 130, stdout: /Type approve/ });
  await assert.rejects(rehearse("SIGHUP"), { code: 129, stdout: /Type approve/ });
  assert.deepEqual(await readdir(output), []);
});
