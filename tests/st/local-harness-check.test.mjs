import assert from "node:assert/strict";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { harnessHost } from "../support/local-harness.mjs";

async function fake(dir, cli, source) {
  await writeFile(join(dir, cli), "#!" + process.execPath + "\n" + source, { mode: 0o700 });
}

test("login checks distinguish CLI sign-in from configuration and redact account data", async t => {
  const { dir, start } = await harnessHost(t);
  await fake(dir, "copilot", `
    process.stdin.once("data", chunk => {
      if (!chunk.toString().includes("auth.getStatus")) process.exit(1);
      const body = JSON.stringify({ id: 1, result: { isAuthenticated: true, login: "private" } });
      process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body.slice(0, 7));
      setTimeout(() => process.stdout.write(body.slice(7)), 20);
    });
  `);
  await fake(dir, "opencode", 'console.log("Provider private\\n└  2 credentials")');
  await fake(dir, "pi", 'console.log("No models available. Use /login")');
  await fake(dir, "cursor-agent", 'console.log("Logged in as private@example.test")');
  await fake(dir, "gemini", 'throw new Error("No noninteractive status command")');
  const { client: c, diagnostics } = await start("*");
  for (const [id, status] of Object.entries({
    codex: "signed_out", claude: "signed_in", copilot: "signed_in", cursor: "signed_in",
    opencode: "configured", pi: "no_credentials", gemini: "unknown",
  })) assert.deepEqual(await c.checkLocalHarness(id, "login"), { kind: "login", status }, id);
  await mkdir(join(dir, ".gemini"), { recursive: true });
  await writeFile(join(dir, ".gemini/oauth_creds.json"), "private");
  assert.equal((await c.checkLocalHarness("gemini", "login")).status, "configured");
  await fake(dir, "claude", 'console.log("private@example.test")');
  assert.equal((await c.checkLocalHarness("claude", "login")).status, "unknown");
  await fake(dir, "codex", 'console.log("Logged in as private@example.test" + " ".repeat(131072))');
  assert.equal((await c.checkLocalHarness("codex", "login")).status, "unknown");
  assert.doesNotMatch(diagnostics(), /private@example/);
});

test("only an authorized local operator can probe an allowed executable with fixed input", async t => {
  const { dir, start, credential } = await harnessHost(t);
  const { address, client: c } = await start("claude");
  const user = await c.createUser("Other");
  for (const scope of ["bots", "groups"]) {
    const app = await c.createApplication(scope, [scope]);
    const peer = new HyperbotClient(address, await c.issueAppCredential(app.id, user.id));
    for (const kind of ["login", "reply"])
      await assert.rejects(peer.checkLocalHarness("claude", kind), { status: scope === "bots" ? 404 : 403 });
  }
  for (const id of ["codex", "../claude", "claude --version"])
    await assert.rejects(c.checkLocalHarness(id, "reply"), { code: "local_harness_unavailable" });
  await assert.rejects(c.checkLocalHarness("claude", "run"), { code: "invalid_harness_check" });
  const result = await fetch(address + "/v1/local-harnesses/check", {
    method: "POST", headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
    body: JSON.stringify({ id: "claude", kind: "reply", prompt: "custom" }),
  });
  assert.equal(result.status, 400);
  await assert.rejects(readFile(join(dir, "checks")), { code: "ENOENT" });
  const [a, b] = await Promise.all([c.checkLocalHarness("claude", "reply"), c.checkLocalHarness("claude", "reply")]);
  assert.deepEqual(a, b);
  assert.equal(a.status, "ready");
  assert.ok(a.elapsedMs > 0);
  assert.equal(await readFile(join(dir, "checks"), "utf8"), "reply\n");
  assert.deepEqual(await c.listBots(), []);
  await unlink(join(dir, "claude"));
  assert.equal((await c.checkLocalHarness("claude", "reply")).status, "missing");
});

test("model failures and mismatched replies never pass the reply check or leak CLI output", async t => {
  const { dir, start } = await harnessHost(t);
  const { client: c, diagnostics } = await start("cursor");
  for (const [code, status] of [[0, "unexpected"], [1, "failed"]]) {
    await fake(dir, "cursor-agent", `
      process.stdin.resume();
      process.stdin.on("end", () => {
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "PRIVATE-TEXT" }));
        console.error("PRIVATE-ERROR");
        process.exitCode = ${code};
      });
    `);
    const check = await c.checkLocalHarness("cursor", "reply");
    assert.equal(check.status, status);
    assert.doesNotMatch(JSON.stringify(check) + diagnostics(), /PRIVATE-/);
  }
});
