import { execFileSync } from "node:child_process";
import test from "node:test";

test("the desktop CONNECT router filters exact targets and counts successful upstream tunnels", () => {
  execFileSync(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", ["tests/support/desktop-proxy.test.py"],
    { timeout: 10000 });
});
