// Browser regression tests for Chat UI quick-search keyboard navigation, composer ergonomics,
// scroll-to-bottom button, Escape quote dismissal, CJK IME guard, and workspace drag-and-drop.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { replyToModelCatalog, modelReply } from "../../../tests/support/openai.mjs";
import { launchStack, testDirectory } from "../../../tests/support/process.mjs";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-ux-owner-fixture";
const workerToken = "hyperbot-ux-worker-fixture";
const accessKey = "hyperbot-ux-access-fixture";

function startModel(t, requests) {
  const server = createServer(async (request, response) => {
    if (replyToModelCatalog(request, response)) return;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const { messages } = body;
    const system = messages.find(({ role }) => role === "system")?.content ?? "";
    const current = messages.findLast(({ role, content }) => role === "user" && typeof content === "string")?.content ?? "";
    if (system.startsWith("Write a brief opening line")) {
      modelReply(response, body, { role: "assistant", content: "" }, { id: "opening", model: "ux-fixture" });
      return;
    }
    requests.push(current);
    const reply = current.includes("LONG_REPLY")
      ? Array.from({ length: 18 }, (_, i) => `Paragraph ${i + 1}: This is a detailed response line to create a tall scrollable conversation thread.`).join("\n\n")
      : "Ack: " + current;
    modelReply(response, body, { role: "assistant", content: reply },
      { id: "reply", model: "ux-fixture", usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve("http://127.0.0.1:" + server.address().port + "/v1")));
}

async function setup(t, viewport = { width: 1100, height: 760 }) {
  const requests = [];
  const modelBase = await startModel(t, requests);
  const directory = await testDirectory(t, "hyperbot-chat-ux-");
  const { client: admin, server } = await launchStack(t, {
    model: { name: "ux-fixture", url: modelBase, key: "test-key" },
    database: join(directory, "hyperbot.db"),
    profile: "application",
    tokens: { api: adminToken, worker: workerToken },
  });
  const baseUrl = server.address;
  const user = await admin.createUser("UX Tester");
  const entry = await admin.createApplication("Chat UX Test", ["bots", "groups"]);
  const credential = await admin.issueAppCredential(entry.id, user.id);
  const client = new HyperbotClient(baseUrl, credential);
  const atlas = await client.createBot("Atlas Bot", "Reply concisely.");
  const beacon = await client.createBot("Beacon Bot", "Reply concisely.");
  const cedar = await client.createBot("Cedar Bot", "Reply concisely.");
  const conversation = await client.createConversation(atlas.id);
  const chat = createChatApp({ baseUrl, accessKey, credential });
  t.after(() => chat.close());
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage({ viewport });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, website, atlas, beacon, cedar, conversation, requests, errors };
}

async function signIn(page, url) {
  await page.goto(url);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator('#connection-state[data-status="connected"]').waitFor();
}

test("Quick-search shortcuts (Ctrl+K, /), ArrowDown/Up + Enter navigation, and desktop composer auto-focus", { timeout: 90_000 }, async (t) => {
  const { page, website, atlas, conversation, errors } = await setup(t);
  await signIn(page, website + "/#bot/" + atlas.id + "/" + conversation.id);

  // Desktop auto-focuses the composer once the thread loads.
  const composer = page.locator("#message-text");
  await page.waitForFunction(() => document.activeElement?.id === "message-text");

  // Typing '/' inside the composer inserts '/' instead of triggering quick search.
  await page.keyboard.type("/hello");
  assert.equal(await composer.inputValue(), "/hello");
  assert.equal(await page.locator("#navigation-search").isHidden(), true);
  await composer.fill("");

  // Ctrl+K opens and focuses quick search even while typing in the composer.
  await page.keyboard.press("Control+k");
  const search = page.locator("#navigation-search");
  await search.waitFor({ state: "visible" });
  assert.equal(await search.evaluate((el) => document.activeElement === el), true);

  // Typing "Bot" matches all 3 bots, highlights the first, and ArrowDown + Enter opens the second match.
  await search.fill("Bot");
  await page.waitForFunction(() => document.querySelectorAll("#nav-items .nav-search-active").length === 1);
  const firstLabel = await page.locator("#nav-items .nav-search-active").getAttribute("aria-label");
  await search.press("ArrowDown");
  const secondLabel = await page.locator("#nav-items .nav-search-active").getAttribute("aria-label");
  assert.notEqual(secondLabel, firstLabel, "ArrowDown moves highlight to next matching conversation");
  await search.press("Enter");
  await page.locator(".workspace-heading h1", { hasText: secondLabel }).waitFor();

  // Escape closes search and returns focus to toggle; pressing '/' outside inputs re-opens search.
  await search.focus();
  await search.press("Escape");
  await search.waitFor({ state: "hidden" });
  await page.keyboard.press("/");
  await search.waitFor({ state: "visible" });
  assert.equal(await search.evaluate((el) => document.activeElement === el), true);

  // Clicking another Bot in the sidebar on desktop auto-focuses the composer.
  await search.press("Escape");
  await page.getByRole("button", { name: "Cedar Bot", exact: true }).click();
  await page.locator(".workspace-heading h1", { hasText: "Cedar Bot" }).waitFor();
  await page.waitForFunction(() => document.activeElement?.id === "message-text");

  // Tooltips communicate keyboard shortcuts.
  const searchTitle = await page.locator("#toggle-search").getAttribute("title");
  assert.match(searchTitle ?? "", /Search conversations \((⌘K|Ctrl\+K)\)/);
  assert.equal(await page.locator("#send-message").getAttribute("title"), "Send");

  assert.deepEqual(errors, []);
});

test("Escape dismisses quote reply, IME keyCode 229 guards Enter, jump-to-bottom scrolls cleanly, and workspace shows drop overlay", { timeout: 90_000 }, async (t) => {
  const { page, website, atlas, conversation, requests, errors } = await setup(t);
  await signIn(page, website + "/#bot/" + atlas.id + "/" + conversation.id);

  // IME keyCode 229 guard: Enter with keyCode 229 must not submit the message.
  const composer = page.locator("#message-text");
  await composer.fill("你好世界");
  await composer.evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(150);
  assert.equal(await composer.inputValue(), "你好世界", "IME confirmation Enter (keyCode 229) must not submit");
  assert.equal(requests.length, 0);

  // Send a long message to test quote Escape dismissal and scroll-to-bottom button.
  await composer.fill("LONG_REPLY please");
  await page.locator("#send-message").click();
  await page.locator(".message-content .message-text", { hasText: "Paragraph 18:" }).waitFor();

  // Quote a message, then dismiss it cleanly with Escape.
  const reply = page.locator(".message-content[data-message-id]").filter({ hasText: "Paragraph 18:" }).first();
  await reply.hover();
  await reply.getByRole("button", { name: "Quote reply", exact: true }).first().click();
  await page.locator("#composer-quote").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.locator("#composer-quote").waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => document.activeElement?.id), "message-text");

  // Scroll up in the long thread: floating jump-to-bottom button appears; clicking it scrolls back to bottom and hides it.
  const jump = page.locator("#jump-to-bottom");
  assert.equal(await jump.isHidden(), true);
  await page.locator("#chat-log").evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event("scroll")); });
  await jump.waitFor({ state: "visible" });
  await jump.click();
  await jump.waitFor({ state: "hidden" });
  await page.waitForFunction(() => {
    const node = document.querySelector("#chat-log");
    return !!node && (node.scrollHeight - node.scrollTop - node.clientHeight < 90);
  });

  // Workspace dragenter shows the calm drop overlay; dragleave hides it.
  const overlay = page.locator("#workspace-drop-overlay");
  assert.equal(await overlay.isHidden(), true);
  await page.locator("#workspace").evaluate((node) => {
    const dt = new DataTransfer();
    dt.items.add(new File(["hello"], "note.txt", { type: "text/plain" }));
    node.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await overlay.waitFor({ state: "visible" });
  await page.locator("#workspace").evaluate((node) => {
    node.dispatchEvent(new DragEvent("dragleave", { bubbles: true, cancelable: true, relatedTarget: document.body }));
  });
  await overlay.waitFor({ state: "hidden" });

  assert.deepEqual(errors, []);
});
