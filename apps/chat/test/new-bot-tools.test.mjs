import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";
import { launchStack } from "../../../tests/support/process.mjs";
import { createChatApp } from "../dist/server.js";

test("New Bot only grants selected tools and standalone Chat leaves them unchecked", { timeout: 45000 }, async t => {
  const credential = randomUUID();
  const { client, server } = await launchStack(t, {
    database: ":memory:", profile: "examples/full-local.profile.json", tokens: { api: credential },
    model: { name: "fixture", url: "http://127.0.0.1:1/v1" }, env: { server: { DEEPSEEK_API_KEY: "fixture" } },
  });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  for (const preselectTools of [true, false]) {
    const accessKey = randomUUID();
    const chat = createChatApp({ baseUrl: server.address, credential, accessKey, preselectTools });
    t.after(() => chat.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(7500);
    await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "New Bot", exact: true }).first().click();
    await page.setViewportSize({ width: 390, height: 720 });
    const form = page.getByRole("dialog", { name: "New Bot" });
    const name = preselectTools ? "Reader" : "Private";
    await form.getByLabel("Name").fill(name);
    await form.getByLabel("Bot instructions").fill("Help me.");
    assert.equal(await form.getByLabel("Search the web").isChecked(), preselectTools);
    assert.equal(await form.getByLabel("Read public webpages").isChecked(), preselectTools);
    await form.getByLabel("Search the web").uncheck();
    await form.getByRole("button", { name: "Create and chat" }).click();
    await page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
    const bot = (await client.listBots()).find(b => b.name === name);
    const enabled = (await client.listBotTools(bot.id)).filter(tool => tool.enabled).map(tool => tool.name).sort();
    assert.deepEqual(enabled, preselectTools ? ["ask_user", "fetch_webpage", "save_text_artifact"] : []);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Tools", exact: true }).click();
    const search = page.getByLabel("Find a tool");
    await search.fill("web_search");
    assert.equal(await page.getByLabel(/Search the web/).isChecked(), false);
    await search.fill("Read public webpages");
    assert.equal(await page.getByLabel(/Read public webpages/).isChecked(), preselectTools);
    await page.close();
  }
});
