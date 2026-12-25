// Browser regression tests for issue #370: quote reply and richer message actions in the Chat UI.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { replyToModelCatalog, modelReply } from "../../../tests/support/openai.mjs";
import { launchStack, testDirectory } from "../../../tests/support/process.mjs";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-actions-owner-fixture";
const workerToken = "hyperbot-actions-worker-fixture";
const accessKey = "hyperbot-actions-access-fixture";

function startModel(t, requests) {
  const server = createServer(async (request, response) => {
    if (replyToModelCatalog(request, response)) return;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const { messages } = body;
    if (messages.some(({ role, content }) => role === "system" && typeof content === "string" && content.includes("Respond with TEXT ONLY"))) {
      modelReply(response, body, { role: "assistant", content: "<summary>Summary</summary>" }, { id: "compact", model: body.model });
      return;
    }
    if (messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      modelReply(response, body, { role: "assistant", content: JSON.stringify({ decision: "respond", effort: "quick", reason: "fixture" }) },
        { id: "group", model: "actions-fixture" });
      return;
    }
    const system = messages.find(({ role }) => role === "system")?.content ?? "";
    const current = messages.findLast(({ role, content }) => role === "user" && typeof content === "string")?.content ?? "";
    if (system.startsWith("Write a brief opening line")) {
      modelReply(response, body, { role: "assistant", content: "" }, { id: "opening", model: "actions-fixture" });
      return;
    }
    let prompt = current;
    let quoted;
    if (prompt.startsWith("{")) {
      try { const parsed = JSON.parse(prompt); quoted = parsed.quoted_message; prompt = parsed.current_request ?? prompt; } catch { /* plain text */ }
    }
    requests.push({ prompt, quoted });
    modelReply(response, body, { role: "assistant", content: "Ack: " + prompt },
      { id: "reply", model: "actions-fixture", usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve("http://127.0.0.1:" + server.address().port + "/v1")));
}

async function setup(t, name) {
  const requests = [];
  const modelBase = await startModel(t, requests);
  const directory = await testDirectory(t, "hyperbot-chat-actions-");
  const { client: admin, server } = await launchStack(t, {
    model: { name: "actions-fixture", url: modelBase, key: "test-key" },
    database: join(directory, "hyperbot.db"),
    profile: "application",
    tokens: { api: adminToken, worker: workerToken },
  });
  const baseUrl = server.address;
  const user = await admin.createUser("Actions Tester");
  const entry = await admin.createApplication("Chat Actions Test", ["bots", "groups"]);
  const credential = await admin.issueAppCredential(entry.id, user.id);
  const client = new HyperbotClient(baseUrl, credential);
  const bot = await client.createBot(name, "Reply concisely.");
  const conversation = await client.createConversation(bot.id);
  const chat = createChatApp({ baseUrl, accessKey, credential });
  t.after(() => chat.close());
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  t.after(() => context.close());
  const page = await context.newPage({ viewport: { width: 1100, height: 760 } });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, context, website, bot, conversation, client, requests, errors };
}

async function signIn(page, url) {
  await page.goto(url);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator('#connection-state[data-status="connected"]').waitFor();
}

async function send(page, text) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send", exact: false }).click();
}

const bubble = (page, text) => page.locator(".message-content[data-message-id]").filter({ has: page.locator(":scope > .message-text", { hasText: text }) }).first();

async function openMenu(page, target) {
  await target.hover();
  await target.getByRole("button", { name: "More message actions" }).click();
  const menu = target.locator(":scope > .message-actions > .message-menu");
  await menu.waitFor({ state: "visible" });
  return menu;
}

test("Quote reply from the toolbar and the menu attaches a dismissible quote chip that reaches the bot and links back", { timeout: 90_000 }, async (t) => {
  const { page, website, bot, conversation, requests, errors } = await setup(t, "Quoter");
  await signIn(page, website + "/#bot/" + bot.id + "/" + conversation.id);
  await send(page, "Draft the launch plan");
  const reply = bubble(page, "Ack: Draft the launch plan");
  await reply.waitFor();
  await send(page, "Second question about budget");
  await bubble(page, "Ack: Second question about budget").waitFor();

  // Toolbar: hovering shows Quote reply; the chip shows author + excerpt and can be dismissed.
  await reply.hover();
  const quoteButton = reply.getByRole("button", { name: "Quote reply", exact: true }).first();
  await quoteButton.waitFor({ state: "visible" });
  await quoteButton.click();
  const composer = page.locator("#composer");
  const chip = composer.locator("#composer-quote");
  await chip.waitFor({ state: "visible" });
  assert.match(await chip.innerText(), /Quoter/);
  assert.match(await chip.innerText(), /Ack: Draft the launch plan/);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "message-text", "quoting focuses the composer");
  await chip.getByRole("button", { name: "Remove quote" }).click();
  assert.equal(await chip.isVisible(), false);

  // Menu: "Reply" and "Quote reply" are both offered and attach the quote.
  let menu = await openMenu(page, reply);
  const labels = await menu.locator(':scope > [role="menuitem"]').allInnerTexts();
  assert.deepEqual(labels.map((label) => label.replace(/\s+/g, " ").trim()), ["Reply", "Quote reply", "Copy text", "Copy request ID", "Copy link", "Read aloud", "More actions ▸"]);
  await menu.getByRole("menuitem", { name: "Quote reply" }).click();
  await chip.waitFor({ state: "visible" });

  await send(page, "?");
  const answer = bubble(page, "Ack: ?");
  await answer.waitFor();
  assert.equal(await chip.isVisible(), false, "sending clears the quote chip");
  const quotedReply = page.locator(".line.own .message-content").filter({ has: page.locator(":scope > .message-text", { hasText: /^Ack: \?$|^\?$/ }) }).first();
  const quoteBlock = quotedReply.getByRole("button", { name: "Go to quoted message" });
  await quoteBlock.waitFor();
  assert.match(await quoteBlock.innerText(), /Ack: Draft the launch plan/);

  // The bot received the quoted message as explicit context.
  const quotedTurn = requests.find(({ prompt }) => prompt === "?");
  assert.ok(quotedTurn, "model saw the follow-up");
  assert.equal(quotedTurn.quoted?.text, "Ack: Draft the launch plan");

  // Clicking the rendered quote scrolls to and highlights the original message.
  await page.locator("#chat-log").evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await quoteBlock.click();
  await page.waitForFunction(() => document.activeElement?.classList.contains("quote-highlight"));
  assert.equal((await page.evaluate(() => document.activeElement?.querySelector(":scope > .message-text")?.textContent))?.trim(), "Ack: Draft the launch plan");

  // Quote survives reload.
  await page.reload();
  await page.getByRole("button", { name: "Go to quoted message" }).first().waitFor();
  assert.deepEqual(errors, []);
});

test("Message menu actions copy text, request IDs and deep links; pin, edit, delete and report work with confirmation", { timeout: 90_000 }, async (t) => {
  const { page, context, website, bot, conversation, client, errors } = await setup(t, "Actor");
  await signIn(page, website + "/#bot/" + bot.id + "/" + conversation.id);
  await send(page, "First own message");
  await bubble(page, "Ack: First own message").waitFor();
  await send(page, "Second own message");
  await bubble(page, "Ack: Second own message").waitFor();

  const own = bubble(page, "First own message");
  const ownId = await own.getAttribute("data-message-id");
  const reply = bubble(page, "Ack: Second own message");

  // Copy text
  let menu = await openMenu(page, reply);
  await menu.getByRole("menuitem", { name: "Copy text" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Ack: Second own message");

  // Copy request ID copies the run id of the reply.
  menu = await openMenu(page, reply);
  await menu.getByRole("menuitem", { name: "Copy request ID" }).click();
  const requestId = await page.evaluate(() => navigator.clipboard.readText());
  const runs = await client.listRuns(conversation.id);
  assert.ok(runs.length >= 2, "conversation has at least 2 runs");
  const expectedRun = runs.find(({ input }) => input === "Second own message");
  assert.ok(expectedRun, "found run for second message");
  assert.equal(requestId, expectedRun.id, "Copy request ID copies the exact run ID");

  // Copy link produces a deep link that opens and highlights the message in a fresh tab.
  menu = await openMenu(page, own);
  await menu.getByRole("menuitem", { name: "Copy link" }).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(new URL(link).hash, "#bot/" + bot.id + "/" + conversation.id + "/message/" + ownId);
  const other = await context.newPage();
  other.setDefaultTimeout(15_000);
  await other.goto(link);
  const linked = other.locator('[data-message-id="' + ownId + '"]');
  await linked.waitFor();
  await other.waitForFunction((id) => document.activeElement?.getAttribute("data-message-id") === id, ownId);
  assert.equal(await linked.evaluate((node) => node.classList.contains("quote-highlight") || getComputedStyle(node).animationName === "quote-highlight"), true, "linked message is highlighted");
  await other.close();

  // Submenu contents; Edit only on own messages.
  menu = await openMenu(page, reply);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  let submenu = menu.locator(".message-submenu");
  await submenu.waitFor({ state: "visible" });
  assert.deepEqual((await submenu.locator('[role="menuitem"]').allInnerTexts()).map((s) => s.trim()), ["Forward/Share", "Pin", "Delete", "Report"]);
  await page.keyboard.press("Escape");
  menu = await openMenu(page, own);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  submenu = menu.locator(".message-submenu");
  await submenu.waitFor({ state: "visible" });
  assert.deepEqual((await submenu.locator('[role="menuitem"]').allInnerTexts()).map((s) => s.trim()), ["Forward/Share", "Pin", "Edit", "Delete", "Report"]);

  // Forward/Share falls back to copying when the Web Share API is missing.
  await page.evaluate(() => { Object.defineProperty(navigator, "share", { value: undefined, configurable: true }); });
  await own.locator(".message-submenu").getByRole("menuitem", { name: "Forward/Share" }).click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /First own message[\s\S]*\/message\//);

  // Pin persists across reload.
  menu = await openMenu(page, own);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  await own.locator(".message-submenu").getByRole("menuitem", { name: "Pin", exact: true }).click();
  await own.locator('[data-flag="pinned"]').waitFor();
  await page.reload();
  await bubble(page, "First own message").locator('[data-flag="pinned"]').waitFor();

  // Edit own message.
  const ownAgain = bubble(page, "First own message");
  menu = await openMenu(page, ownAgain);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  await ownAgain.locator(".message-submenu").getByRole("menuitem", { name: "Edit", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit message" });
  const editText = "First own message (edited) **literal** <em>plain</em>";
  await edit.getByLabel("Message").fill(editText);
  await edit.getByRole("button", { name: "Save" }).click();
  const edited = bubble(page, "First own message (edited)");
  await edited.locator('[data-flag="edited"]').waitFor();
  assert.equal(await edited.locator(":scope > .message-text").textContent(), editText);
  assert.equal(await edited.locator(":scope > .message-text *").count(), 0);

  // Report requires confirmation; cancelling does nothing.
  let target = bubble(page, "Ack: First own message");
  menu = await openMenu(page, target);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  await target.locator(".message-submenu").getByRole("menuitem", { name: "Report" }).click();
  let dialog = page.getByRole("dialog", { name: "Report message" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await target.locator('[data-flag="reported"]').count(), 0);
  menu = await openMenu(page, target);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  await target.locator(".message-submenu").getByRole("menuitem", { name: "Report" }).click();
  await dialog.getByRole("button", { name: "Report", exact: true }).click();
  await target.locator('[data-flag="reported"]').waitFor();

  // Delete requires confirmation and hides the message, also after reload; stored history is unchanged.
  target = bubble(page, /^Second own message$/);
  menu = await openMenu(page, target);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  await target.locator(".message-submenu").getByRole("menuitem", { name: "Delete" }).click();
  dialog = page.getByRole("dialog", { name: "Delete message" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await target.waitFor();
  menu = await openMenu(page, target);
  await menu.getByRole("menuitem", { name: /More actions/ }).click();
  await target.locator(".message-submenu").getByRole("menuitem", { name: "Delete" }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await target.waitFor({ state: "detached" });
  await page.reload();
  await bubble(page, "Ack: Second own message").waitFor();
  assert.equal(await page.locator(".message-content > .message-text", { hasText: /^Second own message$/ }).count(), 0);
  assert.deepEqual(errors, []);
});

test("Message actions are keyboard operable and usable at mobile widths, including in group chats", { timeout: 90_000 }, async (t) => {
  const { page, website, bot, conversation, client, errors } = await setup(t, "Keys");
  await signIn(page, website + "/#bot/" + bot.id + "/" + conversation.id);
  await send(page, "Keyboard target");
  const reply = bubble(page, "Ack: Keyboard target");
  await reply.waitFor();

  // Focus the message, open the menu with Shift+F10, navigate with arrows and activate with Enter.
  await reply.focus();
  await page.keyboard.press("Shift+F10");
  const menu = reply.locator(":scope > .message-actions > .message-menu");
  await menu.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Reply");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Quote reply");
  await page.keyboard.press("Enter");
  const chip = page.locator("#composer-quote");
  await chip.waitFor({ state: "visible" });
  assert.match(await chip.innerText(), /Ack: Keyboard target/);
  await chip.getByRole("button", { name: "Remove quote" }).click();

  // "r" on a focused message starts a quote reply; Escape closes an open menu and restores focus.
  await reply.focus();
  await page.keyboard.press("r");
  await chip.waitFor({ state: "visible" });
  await chip.getByRole("button", { name: "Remove quote" }).click();
  await reply.focus();
  await page.keyboard.press("Shift+F10");
  await menu.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "More message actions");

  // Keyboard Copy link.
  await page.keyboard.press("Enter");
  await menu.waitFor({ state: "visible" });
  await menu.getByRole("menuitem", { name: "Copy link" }).focus();
  await page.keyboard.press("Enter");
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /#bot\/.+\/message\//);

  // Group chat deep link and mobile layout.
  const group = await client.createGroup("Actions Group");
  await client.addGroupMember(group.id, "bot", bot.id);
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto(website + "/#group/" + group.id);
  await page.locator('#connection-state[data-status="connected"]').waitFor();
  await page.getByPlaceholder("Message the group").waitFor();
  await send(page, "@Keys group question **emphasis** <em>plain</em>");
  const groupMessage = bubble(page, "group question");
  await groupMessage.waitFor();
  const groupText = groupMessage.locator(":scope > .message-text");
  assert.match(await groupText.textContent(), /group question \*\*emphasis\*\* <em>plain<\/em>/);
  assert.equal(await groupText.locator("strong, em").count(), 0);
  const answer = page.locator(".message-text.markdown").filter({ hasText: "group question" }).last();
  await answer.locator("strong").waitFor();
  assert.equal(await answer.locator("strong").textContent(), "emphasis");
  assert.match(await answer.textContent(), /<em>plain<\/em>/);
  assert.equal(await answer.locator("em").count(), 0);
  const groupId = await groupMessage.getAttribute("data-message-id");
  const toolbar = groupMessage.locator(":scope > .message-actions");
  // Chat replaces the log on live updates. Resolve and measure the current node in one browser task.
  const opacity = await page.evaluate((id) => {
    const node = document.querySelector(`#chat-log [data-message-id="${CSS.escape(id)}"] > .message-actions`);
    return node && getComputedStyle(node).opacity;
  }, groupId);
  assert.equal(opacity, "1", "touch layout shows the toolbar");
  await toolbar.getByRole("button", { name: "Quote reply", exact: true }).click();
  await chip.waitFor({ state: "visible" });
  await chip.getByRole("button", { name: "Remove quote" }).click();
  await toolbar.getByRole("button", { name: "More message actions" }).click();
  const groupMenu = toolbar.locator(":scope > .message-menu");
  await groupMenu.waitFor({ state: "visible" });
  const box = await groupMenu.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 391, "menu fits the mobile viewport: " + JSON.stringify(box));
  await groupMenu.getByRole("menuitem", { name: "Copy link" }).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(new URL(link).hash, "#group/" + group.id + "/message/" + groupId);
  await page.goto(website + "/#bot/" + bot.id);
  await page.goto(link);
  await page.waitForFunction((id) => document.activeElement?.getAttribute("data-message-id") === id, groupId);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, "no horizontal overflow on mobile: " + overflow);
  assert.deepEqual(errors, []);
});

test("Each message action bar has exactly one Copy button in private and group chats", { timeout: 90_000 }, async (t) => {
  const { page, website, bot, conversation, client, errors } = await setup(t, "Single Copy");
  await signIn(page, website + "/#bot/" + bot.id + "/" + conversation.id);
  await send(page, "Count the **copy** buttons");
  await bubble(page, "Ack: Count the").waitFor();

  // Every visible control that copies the message: the toolbar icon (#370) and the text "Copy" button (#367).
  const copyControls = (bar) => bar.locator(':scope > button[data-cmd="copy-message"], :scope > button.copy-action');
  const assertSingleCopy = async (scope, label) => {
    const bars = page.locator(scope + " .message-content[data-message-id] > .message-actions");
    const count = await bars.count();
    assert.ok(count >= 2, label + ": expected action bars for the user and Bot messages, got " + count);
    for (let index = 0; index < count; index++) {
      const bar = bars.nth(index);
      assert.equal(await copyControls(bar).count(), 1, label + ": action bar " + index + " should have one Copy button");
      assert.equal(await bar.locator(":scope > .copy-action").count(), 0, label + ": no duplicate text Copy button");
    }
  };
  await assertSingleCopy("#chat-log", "private chat");

  // The remaining Copy button still copies the raw Markdown source of a Bot reply.
  const reply = bubble(page, "Ack: Count the");
  await reply.hover();
  await reply.locator(':scope > .message-actions > button[data-cmd="copy-message"]').click();
  await page.locator("#notice").filter({ hasText: "Copied message text." }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Ack: Count the **copy** buttons");

  const group = await client.createGroup("Single Copy Group");
  await client.addGroupMember(group.id, "bot", bot.id);
  await page.goto(website + "/#group/" + group.id);
  await page.locator('#connection-state[data-status="connected"]').waitFor();
  await page.getByPlaceholder("Message the group").waitFor();
  await send(page, "@Single Copy group **question**");
  await page.locator(".room-turn .message-text.markdown").filter({ hasText: "group question" }).last().waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#chat-log .room-turn .message-content[data-message-id] > .message-actions").length >= 2);
  await assertSingleCopy("#chat-log", "group chat");
  assert.deepEqual(errors, []);
});
