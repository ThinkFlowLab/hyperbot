import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { launchStack } from "../../../tests/support/process.mjs";
import { createChatApp } from "../dist/server.js";

test("private settings grant one saved location and isolate shared preferences", { timeout: 60000 }, async t => {
  const { client: admin, server } = await launchStack(t, {
    database: ":memory:", profile: "application", model: { name: "fixture", url: "http://127.0.0.1:1/v1", key: "fixture" },
  });
  const user = await admin.createUser("Tester");
  async function credentialFor(name) {
    return admin.issueAppCredential((await admin.createApplication(name, ["bots", "groups"])).id, user.id);
  }
  const credential = await credentialFor("Chat");
  const client = new HyperbotClient(server.address, credential);
  const peer = new HyperbotClient(server.address, await credentialFor("Other app"));
  await peer.updateOwnerMemory({ preference: "Keep separate" });
  const bot = await client.createBot("Guide", "Assist.");
  const fact = { key: "office", state: "planned", effectiveAt: "2099-01-01T00:00:00.000Z" };
  const prior = await client.addMemory(bot.id, "Use metric units", { tags: ["units"], pinned: true, fact });
  await client.setBotTool(bot.id, "revise_bot_memory", true);
  await client.addMemory(bot.id, "Prefer trains", { tags: ["travel"] });
  const conv = await client.createConversation(bot.id);
  const accessKey = randomUUID();
  const app = createChatApp({ baseUrl: server.address, accessKey, credential });
  t.after(() => app.close());
  const website = await app.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ geolocation: { latitude: 12, longitude: 34, accuracy: 80 } });
  page.setDefaultTimeout(7500);
  await page.goto(website + "/#bot/" + bot.id + "/" + conv.id);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator('#connection-state[data-status="connected"]').waitFor();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByText("Location · Off").click();
  assert.equal(await client.botLocation(bot.id), null);
  const locate = page.getByText("Use my current location");
  await page.context().grantPermissions([], { origin: website });
  await locate.click();
  await page.getByText(/Location permission denied/).waitFor();
  assert.equal(await client.botLocation(bot.id), null);
  await page.getByLabel("City or place").fill("Lisbon");
  await page.getByText("Save place", { exact: true }).click();
  await page.getByText("Location · On").waitFor();
  assert.equal((await client.botLocation(bot.id)).place, "Lisbon");
  await page.context().grantPermissions(["geolocation"], { origin: website });
  await locate.click();
  await page.getByText(/Saved coordinates/).waitFor();
  const saved = await client.botLocation(bot.id);
  assert.equal(saved.precision, "coordinates");
  assert.equal(saved.latitude, 12);
  assert.equal(saved.accuracyMeters, 80);
  assert.equal(await peer.botLocation(bot.id), null);
  await assert.rejects(client.setBotLocation(bot.id, { ...saved, latitude: 91 }), { status: 400 });
  await page.getByText("Remove location").click();
  await page.getByText("Location · Off").waitFor();
  assert.equal(await client.botLocation(bot.id), null);
  await page.evaluate(() => Object.defineProperty(navigator, "geolocation", { value: undefined }));
  await locate.click();
  await page.getByText(/Location unavailable/).waitFor();
  await page.getByRole("tab", { name: "Memory" }).click();
  assert.equal(await page.locator('#bot-tools-panel [data-tool$="_bot_memory"]').count(), 0);
  await page.locator("#memory-approvals summary").click();
  assert.equal(await page.getByLabel("Suggest changes to private notes").isChecked(), true);
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/tools") && r.request().method() === "PUT"),
    page.getByLabel("Suggest new private notes").check()]);
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/history-search") && r.request().method() === "PUT"),
    page.locator("#memory-history").uncheck()]);
  assert.equal((await client.historySearch(bot.id)).enabled, false);
  await page.getByText(/office · planned · 2099/).waitFor();
  await page.getByLabel("Filter notes").selectOption({ label: "units" });
  assert.equal(await page.getByText("Prefer trains", { exact: true }).isVisible(), false);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Edit memory").fill("Use miles");
  await page.locator("#memory-form button[type=submit]").click();
  await page.getByText("Use miles", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Undo last edit" }).click();
  await page.getByText("Use metric units", { exact: true }).waitFor();
  const restored = (await client.listMemories(bot.id)).find(m => m.id === prior.id);
  assert.equal(restored.version, 3);
  assert.deepEqual(restored.updatedFrom.fact, fact);
  assert.equal(await page.getByLabel("Suggest new private notes").isChecked(), true);
  await page.getByText("Recent work and unfinished tasks").click();
  await page.getByText("No recent private tasks.").waitFor();
  await page.locator("#memory-use").uncheck();
  await page.locator("#memory-capture:disabled").waitFor();
  assert.deepEqual(await client.memoryUse(bot.id), { enabled: false });
  assert.equal(await page.locator("#memory-history").isDisabled(), true);
  assert.equal(await page.getByLabel("Suggest changes to private notes").isDisabled(), true);
  await page.locator("#memory-use").check();
  await page.locator("#memory-capture:enabled").waitFor();
  await page.getByText("My private Bots", { exact: true }).click();
  const policy = page.locator("#owner-capture");
  assert.equal(await policy.inputValue(), "inherit");
  for (const value of ["off", "inherit", "on"]) {
    await Promise.all([page.waitForResponse(r => r.url().endsWith("/memory-capture")), policy.selectOption(value)]);
    await page.locator("#owner-capture:enabled").waitFor();
    assert.equal(await page.locator("#memory-capture").isDisabled(), value === "off");
    assert.equal((await client.ownerMemory()).capture, value === "inherit" ? null : value === "on");
  }
  await page.getByLabel("Preference shared with my private Bots").fill("Use metric units.");
  await page.getByText("Save shared preference").click();
  await page.getByText("Shared preference saved.").waitFor();
  assert.deepEqual(await client.ownerMemory(), { capture: true, preference: "Use metric units." });
  assert.equal((await peer.ownerMemory()).preference, "Keep separate");
  await page.getByLabel("Share this preference with").selectOption("selected");
  await page.locator("#selected-bots input").check();
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/me/memory") && r.request().method() === "PATCH"),
    page.getByText("Save shared preference").click()]);
  assert.deepEqual((await client.ownerMemory()).preferenceBotIds, [bot.id]);
  assert.equal((await peer.ownerMemory()).preferenceBotIds, undefined);
});
