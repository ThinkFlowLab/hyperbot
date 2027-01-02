import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

test("workspace invitations appear once and only admins see membership controls", async t => {
  const store = new Store(":memory:");
  const token = randomUUID();
  const api = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute() { assert.fail(); } } });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const owner = new HyperbotClient(baseUrl, token);
  const app = await owner.createApplication("Shared chat for international customer support", ["bots", "groups", "workspace"]);
  const member = await owner.createUser("Taylor");
  const accounts = [token, await owner.issueAppCredential(app.id, member.id)].map(credential => ({ credential, accessKey: randomUUID() }));
  const chat = createChatApp({ baseUrl, accounts });
  t.after(() => chat.close());
  const url = await chat.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole("button", { name, exact: true });
  for (const { accessKey } of accounts.slice().reverse()) {
    await page.goto(url);
    await page.getByLabel("Access key").fill(accessKey);
    await button("Continue").click();
    await button("Open navigation").click();
    await button("Chat settings").click();
    if (accessKey === accounts[0].accessKey) break;
    assert.equal(await button("Workspace").count(), 0);
    await button("Close").click();
    await button("Sign out").click();
    await page.getByLabel("Access key").waitFor();
  }
  await button("Workspace").click();
  await page.getByText("Invite a teammate").click();
  await page.getByLabel("Teammate name").fill("Morgan");
  await page.getByLabel("Application and access").selectOption(app.id);
  await page.getByText("bots, groups, workspace").waitFor();
  assert(await page.locator("dialog[open]").evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await button("Create invitation").click();
  const field = page.getByLabel("Invitation token");
  assert((await field.inputValue()).startsWith("hbi_"));
  await button("Done").click();
  await button("Revoke").waitFor();
  assert.equal(await field.count(), 0);
  const confirm = page.locator("#confirm-dialog");
  await button("Revoke").click();
  await confirm.waitFor();
  await confirm.locator("[data-confirm]").click();
  await confirm.waitFor({ state: "hidden" });
  await button("Revoke").waitFor({ state: "hidden" });
  assert.equal((await owner.listWorkspaceInvitations())[0].status, "revoked");
  await button("Remove").click();
  await confirm.waitFor();
  await confirm.locator("[data-confirm]").click();
  await confirm.waitFor({ state: "hidden" });
  await page.getByText("Members · 1").waitFor();
  assert((await owner.listWorkspaceMembers()).find(m => m.id === member.id).removedAt);
});

test("Bot Inspector drawer toggles, edits About, and the header shares the Bot", { timeout: 60_000 }, async t => {
  const store = new Store(":memory:");
  const token = randomUUID();
  const api = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Done." }; } } });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const owner = new HyperbotClient(baseUrl, token);
  const app = await owner.createApplication("Inspector app", ["bots", "groups", "workspace"]);
  const member = await owner.createUser("Taylor");
  store.enableAbout();
  const bot = store.createBot("Writer", "Write clearly.");
  const conversation = store.createConversation(bot.id, "local-owner");
  const run = store.enqueue(bot.id, conversation.id, "Save a report.", randomUUID()).run;
  const fileId = randomUUID();
  store.tools.registerArtifact({ id: fileId, runId: run.id, groupId: null, name: "report.txt", size: 4, mediaType: "text/plain",
    published: false, createdAt: new Date().toISOString() });
  const accessKey = randomUUID();
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const url = await chat.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const features = (await owner.capabilities()).features;
  await page.goto(url + `/#bot/${bot.id}/${conversation.id}`);
  await page.getByLabel("Access key").fill(accessKey);
  await button("Continue").click();
  const panel = page.locator("#bot-inspector");
  await panel.waitFor();
  assert.equal(await panel.isVisible(), true, "desktop opens the inspector by default");
  await panel.getByRole("heading", { name: "Writer" }).waitFor();
  await panel.locator("[data-about]").getByText("Write clearly.").waitFor();

  await page.locator("[data-inspector-toggle]").click();
  await panel.waitFor({ state: "hidden" });
  await page.reload();
  await page.locator("[data-inspector-toggle][aria-expanded='false']").waitFor();
  assert.equal(await panel.isVisible(), false, "closed preference persists");
  await page.locator("[data-inspector-toggle]").click();
  await panel.waitFor();
  await panel.getByRole("button", { name: "Close Bot details" }).click();
  await panel.waitFor({ state: "hidden" });
  await page.locator("[data-inspector-toggle]").click();
  await panel.waitFor();

  await panel.getByRole("tab", { name: "Activity" }).waitFor();
  await panel.getByRole("tab", { name: "Library" }).click();
  await panel.getByText("report.txt").waitFor();
  await panel.getByRole("tab", { name: "Activity" }).click();
  await panel.locator("[data-tab-body] [data-cmd='open-action']").getByText("Save a report.").waitFor();

  await panel.locator("[data-about-edit]").click();
  await panel.getByLabel("About this Bot").fill("Write warmly.");
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await panel.locator("[data-about]").getByText("Write warmly.").waitFor();
  assert.equal((await owner.getBot(bot.id)).instructions, "Write warmly.");
  await panel.getByRole("button", { name: "About history" }).click();
  await panel.getByText("Version 1", { exact: true }).click();
  await panel.getByRole("button", { name: "Restore About" }).click();
  await panel.locator("[data-about]").getByText("Write clearly.").waitFor();
  await panel.getByRole("button", { name: "Enable chat updates" }).click();
  await panel.getByRole("button", { name: "Pause chat updates" }).click();
  await panel.getByRole("button", { name: "Enable chat updates" }).waitFor();
  assert.equal((await owner.getBot(bot.id)).autoAbout, false);

  assert.equal(await panel.getByRole("button", { name: "Hide Create a routine" }).count(), 1);
  await panel.locator("[data-suggest-open='routine']").click();
  await page.locator("dialog[open]").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "hidden" });
  {
    await panel.getByRole("button", { name: "Hide Create a routine" }).click();
    assert.equal(await panel.getByRole("button", { name: "Hide Create a routine" }).count(), 0);
    await page.reload();
    await panel.waitFor();
    assert.equal(await panel.getByRole("button", { name: "Hide Create a routine" }).count(), 0, "dismissal persists");
  }
  if (features.includes("bot-computer")) {
    const card = panel.locator("[data-computer] .inspector-computer");
    await card.waitFor();
    assert.match(await card.innerText(), /Sleeping|Ready|Starting|Bot in control|Human takeover|Desktop disabled|Temporarily unavailable/);
  }
  else assert.equal(await panel.locator("[data-computer]").count(), 0);

  if (features.includes("workspace-admin")) {
    await button("Share").click();
    const dialog = page.locator("dialog[open]");
    await dialog.getByText("This Bot is not shared yet.").waitFor();
    await dialog.getByLabel("Person").selectOption(member.id);
    await dialog.getByLabel("App").selectOption(app.id);
    await dialog.getByRole("button", { name: "Share", exact: true }).click();
    await page.locator("dialog[open]").getByRole("button", { name: "Revoke share with Taylor" }).waitFor();
    assert.equal((await owner.listBotShares(bot.id)).length, 1);
    await page.locator("dialog[open]").getByRole("button", { name: "Revoke share with Taylor" }).click();
    await page.locator("dialog[open]").getByText("This Bot is not shared yet.").waitFor();
    assert.equal((await owner.listBotShares(bot.id)).length, 0);
    await page.keyboard.press("Escape");
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.removeItem("hyperbot.chat.bot-inspector"));
  await page.reload();
  await page.locator("[data-inspector-toggle][aria-expanded='false']").waitFor();
  assert.equal(await panel.isVisible(), false, "narrow screens start closed");
  await page.locator("[data-inspector-toggle]").click();
  await panel.waitFor();
  const box = await panel.boundingBox();
  assert(box.width >= 300 && box.x >= 0 && box.x + box.width <= 391, "narrow drawer stays on screen: " + JSON.stringify(box));
  assert.deepEqual(errors, []);
});
