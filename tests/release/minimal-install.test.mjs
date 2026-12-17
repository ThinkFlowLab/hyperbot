import test from "node:test";
import { verifyMinimalInstallation } from "../support/minimal-install.mjs";

// Only the local quickstart creates a new Python environment on every run.
const fresh = process.argv.includes("--fresh-venv") && process.env.HYPERBOT_MINIMAL_LIVE === "0";
test("the deployed minimal profile runs Agent Core without optional packages", { timeout: fresh ? 190_000 : 85_000 }, (t) =>
  verifyMinimalInstallation(t, {
    startupTimeoutMs: fresh ? 120_000 : undefined,
    directory: process.env.HYPERBOT_MINIMAL_DIR,
    live: process.env.HYPERBOT_MINIMAL_LIVE === "1",
  }));
