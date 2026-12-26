import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";
import { activatePlugins } from "../../../packages/runtime/dist/index.js";
import { approvalPlans, KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { approvalReviewer } from "../../../packages/execution/dist/index.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { localAdmin } from "../../../packages/persistence/dist/access.js";
import { persistenceServices } from "../../../packages/persistence/dist/ports.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { createChatApp } from "../dist/server.js";

test("Chat saves a scoped approval separately from the current decision and revokes it in Settings", { timeout: 60000 }, async t => {
  const store = new Store(":memory:");
  const botId = store.createBot("Builder", "Build").id;
  const appId = store.access.createApplication("Chat", ["bots"]).id;
  const credential = store.access.issueCredential(appId, localAdmin.userId).token;
  const scope = { botId, appId, userId: localAdmin.userId };
  store.approvalRules.setMode(scope, "manual");
  const host = await activatePlugins([{ id: "store", version: "1", provides: [persistenceServices.store],
    activate: host => host.provide(persistenceServices.store, store) }, approvalReviewer({
      current: () => assert.fail("unexpected model review"), audit: () => {},
      rules: [{ tool: "unit", botId, appId, operation: "test", risk: "low", version: "1", parameters: {},
        root: process.cwd(), files: ["package.json"] }],
    })]);
  const server = createApi({ store, token: randomUUID(), compressor: new RecentTurns(), retriever: new KeywordMemories(),
    reviewPlans: host.require(approvalPlans), closeStoreOnClose: false,
    runtime: { workerId: async () => null, execute: () => assert.fail("unexpected execution") } });
  const baseUrl = await server.listen({ port: 0, host: "127.0.0.1" });
  const accessKey = randomUUID();
  const app = createChatApp({ baseUrl, accessKey, credential });
  t.after(async () => { await app.close(); await server.close(); await host.close(); store.close(); });
  const website = await app.listen({ host: "127.0.0.1", port: 0 });
  const run = store.enqueue(botId, null, "Run unit tests", randomUUID(), store.access.resolve(credential)).run;
  const lease = store.claim();
  store.startToolPause(run.id, "fixture", [{ name: "unit", interruptId: "i", callId: "c", parameters: {},
    definition: { name: "unit", version: "1", description: "fixture", effect: "write", parameters: {} } }], Date.now() + 90000);
  store.releaseRunLease(lease);
  const id = store.tools.calls(store.tools.pause(run.id))[0].id;
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const click = name => page.getByRole("button", { name, exact: true }).click();
  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await click("Continue");
  await click(/Needs attention\s*1/);
  await click("Open task");
  await page.getByText("Save scoped rule").click();
  const confirm = page.locator("#confirm-dialog");
  await click("Never ask");
  await confirm.waitFor();
  await confirm.locator("[data-cancel]").click();
  await confirm.waitFor({ state: "hidden" });
  assert.deepEqual(store.approvalRules.read(scope).rules, []);
  await click("Never ask");
  await confirm.waitFor();
  await confirm.locator("[data-confirm]").click();
  await confirm.waitFor({ state: "hidden" });
  await page.getByText(/Rule saved in Permissions/).waitFor();
  assert.equal(store.approvalRules.read(scope).rules[0].effect, "never_ask");
  assert.equal(store.actions.get(id).status, "pending");
  await click("Close");
  await click("Chat settings");
  await click("Permissions");
  await page.getByText("Never ask · unit").waitFor();
  await click("Use auto-review");
  await confirm.waitFor();
  await confirm.locator("[data-confirm]").click();
  await confirm.waitFor({ state: "hidden" });
  await page.getByText("Auto-review", { exact: true }).waitFor();
  assert.equal(store.approvalRules.read(scope).mode, "auto_review");
  await click("Remove rule for unit");
  await page.getByText("Manual", { exact: true }).waitFor();
  assert.deepEqual(store.approvalRules.read(scope), { mode: "manual", rules: [] });
});
