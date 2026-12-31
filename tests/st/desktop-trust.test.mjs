import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DesktopTrust } from "../../packages/computer/dist/desktop-trust.js";
import { DockerComputerBackend } from "../../packages/computer/dist/docker-computer.js";
import { desktopAuthority } from "../support/desktop-ca.mjs";
import { testDirectory } from "../support/process.mjs";

test("desktop CA changes are isolated, fail closed and never overwrite a good root with an invalid upload", async t => {
  const folder = await testDirectory(t, "hb-ca-");
  const pem = desktopAuthority(folder);
  const id = randomUUID(), trust = new DesktopTrust(folder);
  assert.equal(new DockerComputerBackend("test").setTrustedRoot, undefined);
  assert.throws(() => new DesktopTrust("relative"));
  await assert.rejects(trust.set("../bad", pem));
  assert(await trust.set(id, pem));
  const saved = await trust.read(id);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o644);
  assert.equal(await trust.read(randomUUID()), undefined);
  const leaf = await readFile(join(folder, "server.pem"), "utf8");
  for (const bad of [leaf, "bad", pem + pem, pem + "garbage", "x".repeat(33000), pem.replace(/\n./, "\n!")]) {
    assert.equal(await trust.set(id, bad), false);
    assert.deepEqual(await trust.read(id), saved);
  }
  assert(await trust.set(id, null));
  assert.equal(await trust.read(id), undefined);
});
