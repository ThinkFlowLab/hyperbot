// Browser regression test for issue #744: create a Bot with only a name and start from the onboarding card.
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { defaultBotInstructions } from "../../../packages/contracts/dist/index.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-onboarding-owner-fixture";
const accessKey = "hyperbot-onboarding-access-fixture";

async function openNewBot(page) {
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("menuitem", { name: "New Bot" }).click();
  const sheet = page.getByRole("dialog", { name: "New Bot" });
  await sheet.waitFor();
  return sheet;
}

async function enabledTools(admin, botId) {
  return (await admin.listBotTools(botId)).filter(({ enabled }) => enabled).map(({ name }) => name).sort();
}

test("a Bot created with only a name greets the owner and starts from an onboarding choice without changing its profile", { timeout: 60_000 }, async (t) => {
  const executions = [];
  const store = new Store(":memory:");
  const base = createApi({ store, token: adminToken, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute({ runId, input }) { executions.push(input); return { protocol: 1, runId, output: "Completed: " + input }; } } });
  t.after(() => base.close());
  const address = await base.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, adminToken);
  const chat = createChatApp({ baseUrl: address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, locale: "zh-CN" });
  page.setDefaultTimeout(10_000);
  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();

  // Name only: instructions and tools stay collapsed and optional.
  let sheet = await openNewBot(page);
  assert.equal(await sheet.locator("details.bot-customize").getAttribute("open"), null);
  assert.equal(await sheet.getByLabel("Bot instructions").isVisible(), false);
  await sheet.getByLabel("Name").fill("Research buddy");
  await sheet.getByRole("button", { name: "Create and chat" }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "Research buddy", exact: true, level: 1 }).waitFor();

  const buddy = (await admin.listBots()).find(({ name }) => name === "Research buddy");
  assert.equal(buddy.instructions, defaultBotInstructions);
  const buddyTools = await enabledTools(admin, buddy.id);

  const card = page.locator("[data-onboarding]");
  await card.waitFor();
  assert.equal(await page.evaluate(() => navigator.language), "zh-CN");
  assert.doesNotMatch(await card.innerText(), /\p{Script=Han}/u);
  const owner = (await admin.currentUser()).name;
  assert.equal(await card.locator("[data-onboarding-greeting]").innerText(),
    `Hi ${owner}! I'm Research buddy. How can I help?`);
  const letters = await card.locator(".onboarding-option .onboarding-letter").allInnerTexts();
  assert(letters.length >= 3 && letters.length <= 4, "expected 3–4 options, got " + letters.length);
  assert.deepEqual(letters, ["A", "B", "C", "D"].slice(0, letters.length));
  assert.deepEqual(await card.locator(".onboarding-option span:last-child").allInnerTexts(),
    ["Help with everyday tasks", "Research a topic", "Improve my writing"]);
  // The custom "something else" row continues the lettering: D after three suggestions, E after four.
  const badges = await card.locator(".onboarding-letter").allInnerTexts();
  assert.deepEqual(badges, ["A", "B", "C", "D", "E"].slice(0, letters.length + 1));
  assert.equal(badges.at(-1), String.fromCharCode("A".charCodeAt(0) + letters.length));
  assert.equal(await card.locator(".onboarding-other input").getAttribute("placeholder"), "Describe your task");
  assert.equal(await card.getByRole("textbox", { name: "Something else" }).count(), 1);
  assert.equal(await page.locator(".draft-starters [data-cmd=start-draft]").count(), 0);
  await page.waitForTimeout(500);
  assert.equal(executions.length, 0, "showing the onboarding card must not call the model");

  // Reload before any input keeps the card and still makes no model call.
  await page.reload();
  await card.waitFor();
  assert.equal(executions.length, 0);

  // Clicking a choice sends it as the first user turn.
  const choice = card.locator(".onboarding-option").filter({ hasText: "Research a topic" });
  const choiceLabel = (await choice.innerText()).replace(/^[A-D]\s*/, "").trim();
  assert.equal(choiceLabel, "Research a topic");
  await choice.click();
  await page.getByText("Completed: Be my research partner.", { exact: false }).waitFor();
  await card.waitFor({ state: "detached" });
  assert.equal(executions.length, 1);

  await page.reload();
  await page.getByText("Completed: Be my research partner.", { exact: false }).waitFor();
  await page.getByText("Be my research partner. Help me investigate a topic", { exact: false }).first().waitFor();
  assert.equal(await page.locator("[data-onboarding]").count(), 0);
  const after = await admin.getBot(buddy.id);
  assert.equal(after.instructions, defaultBotInstructions);
  assert.equal(after.profileVersion, buddy.profileVersion);
  assert.deepEqual(await enabledTools(admin, buddy.id), buddyTools);
  assert.equal((await admin.listSchedules()).length, 0);

  // A second name-only Bot starts from custom "Something else" text.
  sheet = await openNewBot(page);
  await sheet.getByLabel("Name").fill("Helper");
  await sheet.getByRole("button", { name: "Create and chat" }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "Helper", exact: true, level: 1 }).waitFor();
  await card.waitFor();
  assert.deepEqual(await card.locator(".onboarding-option span:last-child").allInnerTexts(),
    ["Help with everyday tasks", "Research a topic", "Improve my writing"]);
  assert.equal(executions.length, 1);
  const helper = (await admin.listBots()).find(({ name }) => name === "Helper");
  const helperTools = await enabledTools(admin, helper.id);

  const other = card.getByRole("textbox", { name: "Something else" });
  await other.fill("Help me plan my week");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByText("Completed: Help me plan my week", { exact: true }).waitFor();
  assert.equal(executions.length, 2);
  await page.reload();
  await page.getByText("Completed: Help me plan my week", { exact: true }).waitFor();
  assert.equal(await page.locator("[data-onboarding]").count(), 0);
  const helperAfter = await admin.getBot(helper.id);
  assert.equal(helperAfter.instructions, defaultBotInstructions);
  assert.equal(helperAfter.profileVersion, helper.profileVersion);
  assert.deepEqual(await enabledTools(admin, helper.id), helperTools);

  // A Bot created with explicit instructions keeps the previous empty-state drafts.
  sheet = await openNewBot(page);
  await sheet.getByLabel("Name").fill("Editor");
  await sheet.getByText("Customize instructions & tools").click();
  await sheet.getByLabel("Bot instructions").fill("Edit text carefully.");
  await sheet.getByRole("button", { name: "Create and chat" }).click();
  await sheet.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "Editor", exact: true, level: 1 }).waitFor();
  await page.locator("[data-cmd=start-draft]").first().waitFor();
  assert.equal(await page.locator("[data-onboarding]").count(), 0);
  assert.equal((await admin.listBots()).find(({ name }) => name === "Editor").instructions, "Edit text carefully.");
  assert.equal(executions.length, 2);
});
