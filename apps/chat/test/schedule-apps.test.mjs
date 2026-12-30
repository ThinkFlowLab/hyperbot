import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { localAdmin } from "../../../packages/persistence/dist/access.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { ComposioProvider } from "../../../packages/composio/dist/gateway.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

test("a private schedule lists accounts, saves selected reads and clears them on destination change", async t => {
  const store = new Store(":memory:");
  for (const toolkit of ["mail", "calendar"]) {
    store.connections.saveLink(toolkit, toolkit, localAdmin, toolkit, "config", toolkit, Date.now() + 60000);
    assert(store.connections.activateLink(store.connections.link(toolkit)));
  }
  const connector = new ComposioProvider(store, { async listToolkits() { return []; } },
    new Map(), new URL("https://example.test"), undefined, undefined, true);
  const token = "chat-schedule-owner-fixture", accessKey = "chat-schedule-access-fixture";
  const api = createApi({ store, token, connector, memories: store, logger: false, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), runtime: { async execute() { throw new Error("unexpected model"); } } });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(baseUrl, token);
  const bot = await client.createBot("Reader", "Report");
  const conversation = await client.createConversation(bot.id);
  await client.createSchedule({ name: "Report", botId: bot.id, conversationId: conversation.id,
    startAtLocal: "2040-01-01T00:01", cadence: "daily", instruction: "Review", timeZone: "UTC" });
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
  const button = name => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Access key").fill(accessKey);
  await button("Continue").click();
  await button("Automations").click();
  const form = page.locator("form.schedule-edit-form");
  await button("Edit").click();
  await form.getByLabel("mail", { exact: true }).check();
  await button("Save changes").click();
  await page.getByText("Verified reads · mail", { exact: true }).waitFor();
  assert.deepEqual((await client.listSchedules())[0].readApps, ["mail"]);
  await button("Edit").click();
  await form.getByLabel("mail", { exact: true }).waitFor();
  assert(await form.getByLabel("mail", { exact: true }).isChecked());
  await form.getByLabel("Deliver to").selectOption("");
  assert(await form.locator("[data-read-apps]").isHidden());
  await button("Save changes").click();
  await form.waitFor({ state: "hidden" });
  assert.equal((await client.listSchedules())[0].readApps, undefined);
});
