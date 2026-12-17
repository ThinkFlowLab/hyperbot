// Run from the source root with Node 24, pnpm and Python 3.12.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const start = performance.now();
const scratch = mkdtempSync(join(tmpdir(), "hyperbot-first-reply-"));
const directory = join(scratch, "platform");
const venv = join(scratch, "python");
const python = join(venv, "bin", "python");
const env = { ...process.env };
delete env.NODE_PATH;

function run(command, ...args) {
  execFileSync(command, args, { stdio: "inherit", env });
}

try {
  run("python3.12", "-m", "venv", venv);
  run(python, "-m", "pip", "install", "-r", "packages/agent-core/worker/requirements.txt");
  run("pnpm", "install", "--frozen-lockfile");
  run("pnpm", "exec", "tsc", "-b", "packages/platform", "packages/sdk");
  run("pnpm", "--filter", "@hyperbot/platform", "--prod", "--no-optional", "deploy", "--legacy", directory);
  for (const name of Object.keys(env)) {
    if (/^(HYPERBOT_|OPENAI_|DEEPSEEK_)/.test(name)) delete env[name];
  }
  env.HYPERBOT_MINIMAL_DIR = directory;
  env.HYPERBOT_TEST_PYTHON = python;
  env.HYPERBOT_MINIMAL_LIVE = "0";
  console.log(`Installed and built in ${Math.ceil((performance.now() - start) / 1000)}s. Starting the Worker in a fresh Python environment…`);
  run(process.execPath, "tests/release/minimal-install.test.mjs", "--fresh-venv");
  console.log(`Verified a minimal Bot with a local model fixture in ${Math.ceil((performance.now() - start) / 1000)}s.`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
