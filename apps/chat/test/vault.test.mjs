import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { localAdmin } from "../../../packages/persistence/dist/access.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { LocalVault } from "../../../packages/vault/dist/index.js";

import { chromium } from "playwright";
import { actionCard } from "@hyperbot/local-app/actions";
import { start } from "../../../tests/support/process.mjs";

test("website login review displays only the approved target and cannot save an allow rule", () => {
  const toolName = "computer_browser_fill_secret";
  const html = actionCard({ id: "fixture", kind: "approval", toolName,
    parameters: { field: "password", label: "<Team>", origin: "https://example.test", secret: "hidden-fixture" },
    approvalPlan: { tool: toolName, risk: "low" } }, "Guide", { reviewRules: true });
  assert.match(html, /Fill password.*&lt;Team&gt;/);
  assert.match(html, /https:\/\/example\.test/);
  assert.doesNotMatch(html, /hidden-fixture|Save scoped rule/);
});

test("a human owner can save, reassign, rotate and remove a login without reading secrets", async t => {
  const store = new Store(":memory:");
  const token = randomUUID(), accessKey = randomUUID();
  const vault = new LocalVault(":memory:", randomBytes(32).toString("base64"));
  const server = createApi({ store, token, vaultAdmin: vault, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    runtime: { workerId: async () => null, execute: () => assert.fail() } });
  t.after(async () => { await server.close(); vault.close(); });
  const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(baseUrl, token);
  const scope = await client.createApplication("Limited", ["bots"]);
  const limited = new HyperbotClient(baseUrl, await client.issueAppCredential(scope.id, localAdmin.userId));
  assert.ok(!(await limited.capabilities()).features.includes("vault-logins"));
  const bot = await client.createBot("Guide", "Assist.");
  const other = await client.createBot("Other", "Test");
  const { address: website } = await start(t, process.execPath, "apps/chat/dist/main.js", {
    HYPERBOT_CHAT_PORT: "0", HYPERBOT_API_URL: baseUrl, HYPERBOT_CHAT_ACCOUNTS_FILE: "",
    HYPERBOT_CHAT_CREDENTIAL: token, HYPERBOT_CHAT_ACCESS_KEY: accessKey, HYPERBOT_CHAT_ORIGIN: "",
    HYPERBOT_VAULT_KEY: "", HYPERBOT_CHAT_LOCAL_KEY_PATH: "",
  }, "Hyperbot Chat listening at ");
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(9000);
  const responses = [];
  page.on("response", r => {
    if (r.url().includes("/api/logins") && r.status() !== 204) responses.push(r.text());
  });
  const button = name => page.getByRole("button", { name, exact: true });
  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await button("Continue").click();
  await page.locator('#connection-state[data-status="connected"]').waitFor();
  await button("Chat settings").click();
  await button("Website logins").click();
  await page.getByLabel("Login label").fill("Example");
  await page.getByLabel("HTTPS origin").fill("https://example.test");
  await page.getByLabel("Allowed Bot").selectOption(bot.id);
  await page.getByLabel("Username (optional)").fill("hidden-fixture");
  await page.getByLabel("Password", { exact: true }).fill("saved-fixture");
  await button("Save login").click();
  const entry = page.locator("[data-entry]");
  await entry.getByText("https://example.test · Guide").waitFor();
  await entry.getByLabel("Allowed Bot").selectOption(other.id);
  await button("Assign Bot").click();
  await entry.getByText("https://example.test · Other").waitFor();
  const [before] = await client.listVaultEntries();
  assert.equal(before.botId, other.id);
  const prior = await entry.elementHandle();
  await entry.getByLabel("Password").fill("rotated-fixture");
  await button("Replace password").click();
  await prior.waitForElementState("hidden");
  assert.notEqual((await client.listVaultEntries())[0].revision, before.revision);
  assert.equal(await page.locator('#sheet input[type=password]').evaluateAll(inputs => inputs.every(v => !v.value)), true);
  assert.doesNotMatch(JSON.stringify([await Promise.all(responses), await page.content(),
    await page.evaluate(() => [localStorage, sessionStorage])]), /(?:saved|hidden|rotated)-fixture/);
  await button("Delete login").click();
  const confirm = page.locator("#confirm-dialog");
  await confirm.waitFor();
  await confirm.locator("[data-confirm]").click();
  await confirm.waitFor({ state: "hidden" });
  await entry.waitFor({ state: "detached" });
  assert.deepEqual(await client.listVaultEntries(), []);
  await page.getByLabel("Username (optional)").fill("dismissed-username");
  await page.getByLabel("Password", { exact: true }).fill("dismissed-fixture");
  await page.locator("#sheet [data-close]").click();
  await page.waitForFunction(() => !document.querySelector('#sheet input[type=password]'));
  await button("Chat settings").click();
  await button("Website logins").click();
  assert.equal(await page.getByLabel("Password", { exact: true }).inputValue(), "");
  assert.equal(await page.getByLabel("Username (optional)").inputValue(), "");
  assert.equal((await page.content()).includes(token), false);
});
