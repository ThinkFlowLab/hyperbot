import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { benchmark } from "../support/group-chat.mjs";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { spawnApi, spawnWorker, testDirectory } from "../support/process.mjs";

test("group chat first-pass delivery", { timeout: 1_800_000 }, async t => {
  const { model, key, url } = deepSeekSettings();
  const tokens = { worker: randomUUID(), api: randomUUID() };
  const db = join(await testDirectory(t, "group-bench-"), "state.sqlite");
  const options = { includeDiagnostics: false };
  const worker = await spawnWorker(t, tokens.worker, { name: model, key, url: url.href }, {}, undefined, options);
  const api = await spawnApi(t, worker, tokens, db, { HYPERBOT_PROFILE: "application" }, options);
  const report = await benchmark(new HyperbotClient(api.address, tokens.api), model);
  await writeFile("group-chat-results.json", JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `Group chat (${report.mode}) · ${report.passed}/${report.total} first-pass cases · ${report.calls} calls\n`);
  }
  assert(report.parallel.passed && report.sequential.passed, "No passing case in a group reply mode");
});
