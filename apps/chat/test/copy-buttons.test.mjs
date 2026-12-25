// Browser regression test for issue #367: Copy buttons for messages and fenced code blocks in the Chat UI.
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-copy-owner-fixture";
const accessKey = "hyperbot-copy-access-fixture";

const code = 'for f in *.log; do\n  echo "$f"   \n  grep -c ERROR "$f"\ndone';
const reply = [
  "Here is the **script** you asked for:",
  "",
  "```bash",
  code,
  "```",
  "",
  "Run it from the logs directory.",
].join("\n");
const userText = "Show me a script that counts ERROR lines\nin every *.log file, please.";

async function setup(t, browserOptions = {}) {
  const store = new Store(":memory:");
  const base = createApi({ store, token: adminToken, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: reply }; } } });
  t.after(() => base.close());
  const address = await base.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, adminToken);
  const bot = await admin.createBot("Scripter", "Reply with a script.");
  const conversation = await admin.createConversation(bot.id);
  const chat = createChatApp({ baseUrl: address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, ...browserOptions });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${website}/#bot/${bot.id}/${conversation.id}`);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("textbox", { name: "Message" }).fill(userText);
  await page.getByRole("button", { name: "Send", exact: false }).click();
  const answer = page.locator(".line.answer .message-text.markdown").filter({ has: page.locator(".md-code-block") }).last();
  await answer.waitFor();
  return { page, answer, pageErrors };
}

const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText());

// The toolbar's icon Copy button confirms through the polite status notice.
const expectCopiedNotice = (page) => page.locator("#notice").filter({ hasText: "Copied message text." }).waitFor();

async function expectFeedback(button) {
  await button.filter({ hasText: /^Copied$/ }).waitFor();
  assert.equal(await button.getAttribute("aria-label"), "Copied");
  await button.filter({ hasText: /^Copy$/ }).waitFor({ timeout: 5_000 });
}

test("Chat copies raw message text and exact fenced code with visible Copied feedback", { timeout: 60_000 }, async (t) => {
  const { page, answer, pageErrors } = await setup(t, { permissions: ["clipboard-read", "clipboard-write"] });

  // Copy buttons sit outside the message body, so rendered message text never contains button labels.
  assert.equal(await page.locator(".message-text .copy-action, .message-text .quote-action, .message-text .message-actions").count(), 0);
  const own = page.locator(".line.own .message-text").last();
  assert.equal((await own.textContent()).trim(), userText);
  assert.equal(await answer.locator(".md > p").first().textContent(), "Here is the script you asked for:");
  const codeBlock = answer.locator(".md-code-block > pre > code");
  assert.equal(await codeBlock.textContent(), `${code}\n`);
  assert.doesNotMatch(await answer.textContent(), /Quote message/);
  assert.equal((await answer.textContent()).split("Copy").length - 1, 1, "only the code block's own Copy label is inside the rendered reply");

  // Assistant message: copies the raw Markdown source, not the rendered text or UI labels.
  const answerCopy = page.locator(".line.answer .message-content > .message-actions > .message-action[data-cmd='copy-message']").last();
  assert.equal(await answerCopy.getAttribute("aria-label"), "Copy text");
  await answerCopy.click();
  await expectCopiedNotice(page);
  assert.equal(await clipboard(page), reply);

  // User message: copies the original multi-line text.
  const ownCopy = page.locator(".line.own .message-content > .message-actions > .message-action[data-cmd='copy-message']").last();
  await ownCopy.click();
  await expectCopiedNotice(page);
  assert.equal(await clipboard(page), userText);

  // Fenced code block: copies exactly the code, without fences, language, header label or the extra trailing newline.
  const codeCopy = answer.locator(".md-code-block > .md-code-header > .copy-code");
  assert.equal(await codeCopy.getAttribute("aria-label"), "Copy code");
  assert.equal(await answer.locator(".md-code-header .md-code-lang").textContent(), "bash");
  await codeCopy.click();
  await expectFeedback(codeCopy);
  assert.equal(await clipboard(page), code);

  // Keyboard activation works too.
  await answerCopy.focus();
  await page.keyboard.press("Enter");
  await expectCopiedNotice(page);

  // Buttons survive a reload with the persisted conversation.
  await page.reload();
  await page.locator(".md-code-block > .md-code-header > .copy-code").last().waitFor();
  assert.equal(await page.locator(".message-content > .message-actions > .message-action[data-cmd='copy-message']").count(), 2);
  assert.equal(await page.locator(".copy-action").count(), 0, "the #370 toolbar does not also render the #367 text Copy button");
  assert.deepEqual(pageErrors, []);
});

test("Chat Copy buttons fall back to the legacy copy command and report failures without failing silently", { timeout: 60_000 }, async (t) => {
  const { page, answer, pageErrors } = await setup(t);
  // Simulate a non-secure context where navigator.clipboard is unavailable, recording legacy copies.
  await page.evaluate(() => {
    Object.defineProperty(Navigator.prototype, "clipboard", { configurable: true, get: () => undefined });
    window.legacyCopies = [];
    window.legacyResult = true;
    document.execCommand = (command) => {
      if (command !== "copy") return false;
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement) window.legacyCopies.push(active.value);
      return window.legacyResult;
    };
  });
  assert.equal(await page.evaluate(() => navigator.clipboard), undefined);

  const codeCopy = answer.locator(".md-code-block > .md-code-header > .copy-code");
  await codeCopy.click();
  await codeCopy.filter({ hasText: /^Copied$/ }).waitFor();
  const ownCopy = page.locator(".line.own .message-content > .message-actions > .message-action[data-cmd='copy-message']").last();
  await ownCopy.click();
  await expectCopiedNotice(page);
  assert.deepEqual(await page.evaluate(() => window.legacyCopies), [code, userText]);
  assert.equal(await page.locator("textarea[aria-hidden=true]").count(), 0, "temporary textarea is cleaned up");

  // When copying is impossible, the button says so and a non-blocking status message explains why.
  await page.evaluate(() => { window.legacyResult = false; });
  const answerCopy = page.locator(".line.answer .message-content > .message-actions > .message-action[data-cmd='copy-message']").last();
  await answerCopy.click();
  const notice = page.locator("#notice");
  await notice.filter({ hasText: /Could not copy automatically/ }).waitFor();
  assert.equal(await notice.getAttribute("role"), "status");
  assert.equal(await answerCopy.locator("svg").count(), 1, "the icon Copy button keeps its icon");
  assert.deepEqual(pageErrors, []);
});
