import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { Store } from "../../../packages/persistence/dist/store.js";
import { ScheduleChecks } from "../../../packages/persistence/dist/schedule-checks.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

test("the owner previews, approves and removes a check in Chat without dispatching a run", { timeout: 30000 }, async t => {
  const store = new Store(":memory:");
  let change = false;
  store.schedules.monitor.sources = new ScheduleChecks(new Map([["issues", {
    granted: () => true, effect: "read", snapshot: () => change ? "New item" : { wake: false, summary: "No new items" },
  }]]));
  const token = "chat-check-owner-fixture", accessKey = "chat-check-access-fixture";
  let calls = 0;
  const api = createApi({ store, token, memories: store, logger: false, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: { async execute() { calls++; throw new Error("unexpected model"); } } });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(baseUrl, token);
  const bot = await client.createBot("Watcher", "Report");
  await client.createSchedule({ name: "Monitor", botId: bot.id, startAtLocal: "2040-01-01T00:01",
    cadence: "daily", instruction: "Review", timeZone: "UTC" });
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  page.setDefaultTimeout(5000);
  await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
  await page.getByLabel("Access key").fill(accessKey);
  const button = name => page.getByRole("button", { name, exact: true });
  await button("Continue").click();
  await button("Open navigation").click();
  await button("Automations").click();
  const summary = page.getByText("Silent check", { exact: true });
  await summary.click();
  const approved = page.getByLabel("I approve these schedule changes");
  await approved.check();
  await page.getByLabel("issues", { exact: true }).check();
  assert.equal(await approved.isChecked(), false);
  await button("Test check").click();
  await page.getByText("Would stay silent · No new items").waitFor();
  change = true;
  await button("Test check").click();
  await page.getByText("Would run · Change detected").waitFor();
  await button("Save check").click();
  const current = async () => (await client.listSchedules())[0].check.configured;
  assert.equal(await current(), undefined);
  await approved.check();
  await button("Save check").click();
  await page.getByText("Silent check · 0 checks · 0 wakes").click();
  assert.deepEqual((await current()).reads, ["issues"]);
  await page.getByLabel("issues", { exact: true }).uncheck();
  await approved.check();
  await button("Save check").click();
  await summary.waitFor();
  assert.equal(await current(), undefined);
  assert.equal(calls, 0);
});
