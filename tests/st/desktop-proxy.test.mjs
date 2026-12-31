import assert from "node:assert/strict";
import { DockerComputerBackend } from "../../packages/computer/dist/docker-computer.js";
import { execFileSync } from "node:child_process";
import test from "node:test";

test("the desktop CONNECT router filters exact targets and counts successful upstream tunnels", () => {
  execFileSync(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", ["tests/support/desktop-proxy.test.py"],
    { timeout: 10000 });
});

test("desktop routing is opt-in and rejects malformed operator configuration", () => {
  const create = (hosts, endpoint = "http://proxy.test") =>
    new DockerComputerBackend("test", "docker", undefined, { endpoint, hosts });
  assert.equal(new DockerComputerBackend("test").routedConnections, undefined);
  for (const bad of ["", "*.test", "127.0.0.1", "valid.test,", "bad..test", "host", "bad.test:443"])
    assert.throws(() => create(bad));
  for (const bad of ["https://proxy.test", "http://user@proxy.test", "http://proxy.test/path", "not a url"])
    assert.throws(() => create("ok.test", bad));
  assert.equal(typeof create("ok.test, More.test").routedConnections, "function");
});
