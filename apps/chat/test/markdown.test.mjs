// Browser regression test for issue #364: Markdown tables, links, code and XSS safety in the Chat UI.
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-markdown-owner-fixture";
const accessKey = "hyperbot-markdown-access-fixture";

const columns = ["#", "Link", "Title", "Author", "Labels", "Updated", "Comments", "Milestone"];
const reply = [
  "Here are the **open** issues with `priority:P0` and *details*:",
  "",
  "| Summary | Result |",
  "| --- | --- |",
  "| The browser should display the full description of each change in the conversation without hiding the outcome in the next column. | Approved |",
  `| ${"long".repeat(36)} | Pending |`,
  "",
  "| Instance | GPUs | Why |",
  "| --- | --- | --- |",
  `| Small | 2 | ${"A detailed comparison of training configurations. ".repeat(5)} |`,
  `| Large | 4 | ${"long".repeat(36)} |`,
  "",
  `| ${columns.join(" | ")} |`,
  `| ${columns.map(() => "---").join(" | ")} |`,
  ...Array.from({ length: 6 }, (_, index) => `| ${index + 1} | [issue ${index + 1}](https://github.com/ThinkFlowLab/hyperbot/issues/${364 + index})`
    + `| A deliberately long issue title number ${index + 1} that keeps the table wide | hsliuustc0106 | priority:P0, bug | 2026-12-19 | ${index} | none |`),
  "",
  "Bare link: https://example.com/issues/123 and unsafe [click](javascript:alert(1)).",
  "",
  "```ts",
  "const answer = \"<b>not bold</b>\";",
  "```",
  "",
  "- first item",
  "- second item",
  "",
  '<script>window.xssFlag = 1</script> <img src=x onerror="window.xssFlag = 2">',
].join("\n");
const userText = "Show **issues** | a | b | https://example.com <b>mine</b>";

test("Chat renders Markdown tables, links, code and lists in assistant replies while keeping HTML escaped", { timeout: 60_000 }, async (t) => {
  let output = reply;
  const store = new Store(":memory:");
  const base = createApi({ store, token: adminToken, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output }; } } });
  t.after(() => base.close());
  const address = await base.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, adminToken);
  const bot = await admin.createBot("Reader", "Reply with Markdown.");
  const conversation = await admin.createConversation(bot.id);
  const chat = createChatApp({ baseUrl: address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const scriptResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/markdown.js");
  await page.goto(`${website}/#bot/${bot.id}/${conversation.id}`);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  assert.equal((await scriptResponse).status(), 200, "Chat serves /markdown.js");
  await page.getByRole("textbox", { name: "Message" }).fill(userText);
  await page.getByRole("button", { name: "Send", exact: false }).click();

  const answer = page.locator(".line.answer .message-text.markdown").filter({ has: page.locator("table") }).last();
  await answer.waitFor();

  // GFM table rendered inside a horizontally scrollable wrapper.
  const tables = answer.locator(".md-table-wrap");
  assert.equal(await tables.count(), 3);
  const wrapper = tables.last();
  assert.equal(await wrapper.locator("table").count(), 1);
  assert.equal(await wrapper.locator("thead th").count(), columns.length);
  assert.equal(await wrapper.locator("tbody tr").count(), 6);
  const scroll = await wrapper.evaluate((node) => {
    const style = getComputedStyle(node);
    return { overflowX: style.overflowX, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
      padding: getComputedStyle(node.querySelector("td")).paddingLeft };
  });
  assert.equal(scroll.overflowX, "auto");
  assert.ok(scroll.scrollWidth > scroll.clientWidth, `wide table scrolls horizontally: ${JSON.stringify(scroll)}`);
  assert.equal(scroll.padding, "8px");
  const logOverflow = await page.locator("#chat-log").evaluate((node) => node.scrollWidth - node.clientWidth);
  assert.ok(logOverflow <= 1, `the table does not widen the chat log (overflow ${logOverflow})`);
  for (const theme of ["light", "dark"]) {
    await page.evaluate(value => document.documentElement.dataset.appearance = value, theme);
    const colors = await tables.evaluateAll(nodes => nodes.map(node => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--paper)";
      node.append(probe);
      const paper = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const style = getComputedStyle(node);
      return { paper, surface: style.backgroundColor, attachments: style.backgroundAttachment };
    }));
    for (const { paper, surface, attachments } of colors) {
      assert.match(paper, /^rgb\(/);
      assert.equal(surface, paper, theme);
      assert.equal(attachments, "local, local, scroll, scroll");
    }
  }
  for (const width of [1100, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const comparison = await tables.first().evaluate(node => {
      const [summary, result] = node.querySelectorAll("td");
      const lines = document.createRange();
      lines.selectNodeContents(summary);
      return {
        wrapped: lines.getClientRects().length > 1,
        visible: result.getBoundingClientRect().right <= node.getBoundingClientRect().right,
        overflow: node.scrollWidth - node.clientWidth,
      };
    });
    assert.deepEqual(comparison, { wrapped: true, visible: true, overflow: 0 });
    const layout = await tables.nth(1).evaluate(node => {
      const lines = cell => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return range.getClientRects().length;
      };
      return { headers: [...node.querySelectorAll("th")].map(lines),
        wraps: [...node.querySelectorAll("td:last-child")].every(cell => lines(cell) > 1),
        overflow: node.scrollWidth - node.clientWidth };
    });
    assert.deepEqual(layout, { headers: [1, 1, 1], wraps: true, overflow: 0 });
    const dimensions = await wrapper.evaluate(node => {
      const style = getComputedStyle(node);
      const bubble = node.closest(".message-text");
      node.scrollLeft = node.scrollWidth;
      return { moved: node.scrollLeft, attachments: style.backgroundAttachment,
        overflow: Math.max(bubble.scrollWidth - bubble.clientWidth,
          document.documentElement.scrollWidth - innerWidth),
        lastColumn: node.querySelector("th:last-child").getBoundingClientRect().right,
        right: node.getBoundingClientRect().right };
    });
    assert.ok(dimensions.moved > 0 && dimensions.overflow <= 1, JSON.stringify(dimensions));
    assert.ok(dimensions.lastColumn <= dimensions.right);
    assert.equal(dimensions.attachments, "local, local, scroll, scroll");
  }

  // Links are clickable and open safely in a new tab.
  const links = answer.locator("a");
  const hrefs = await links.evaluateAll((nodes) => nodes.map((node) => [node.getAttribute("href"), node.getAttribute("target"), node.getAttribute("rel")]));
  assert.ok(hrefs.length >= 7, `expected table links and the bare URL, got ${JSON.stringify(hrefs)}`);
  for (const [href, target, rel] of hrefs) {
    assert.match(href, /^https?:\/\//);
    assert.equal(target, "_blank");
    assert.equal(rel, "noopener noreferrer");
  }
  assert.ok(hrefs.some(([href]) => href === "https://example.com/issues/123"));
  assert.ok(hrefs.some(([href]) => href === "https://github.com/ThinkFlowLab/hyperbot/issues/364"));
  assert.equal(await answer.locator('a[href^="javascript"]').count(), 0);
  assert.match(await answer.innerText(), /\[click\]\(javascript:alert\(1\)\)/);

  // Inline code, fenced code block, emphasis and lists.
  assert.equal(await answer.locator("p code", { hasText: "priority:P0" }).first().evaluate((node) => node.tagName), "CODE");
  const codeBlock = answer.locator(".md-code-block > pre > code.language-ts");
  assert.equal((await codeBlock.textContent()).trim(), 'const answer = "<b>not bold</b>";');
  assert.equal(await answer.locator("strong", { hasText: "open" }).count(), 1);
  assert.equal(await answer.locator("em", { hasText: "details" }).count(), 1);
  assert.deepEqual(await answer.locator("ul > li").allTextContents(), ["first item", "second item"]);

  // XSS payloads stay visible text and never execute.
  assert.equal(await answer.locator("script, img").count(), 0);
  assert.match(await answer.innerText(), /<script>window.xssFlag = 1<\/script>/);
  assert.equal(await page.evaluate(() => window.xssFlag), undefined);

  // User messages stay plain escaped text.
  const own = page.locator(".line.own .message-text").last();
  assert.equal((await own.innerText()).trim(), userText);
  assert.equal(await own.locator("strong, table, a, code").count(), 0);

  // The persisted reply still renders Markdown after a reload.
  await page.reload();
  const reloaded = page.locator(".line.answer .message-text.markdown .md-table-wrap table").last();
  await reloaded.waitFor();
  assert.equal(await page.evaluate(() => window.xssFlag), undefined);
  output = [
    String.raw`[#13246 — \[Tracking\] Title](https://example.org/13246)`, "",
    String.raw`- [#13170](https://example.org/13170) \[1/2\] Title`, "",
    "计算结果", "", "| 指标 | 表达式 | 数值 |", "| --- | :---: | ---: |",
    String.raw`| 绝对值 | $|x|$ | 3 |`,
    String.raw`| 平均值 | $\frac{a+b}{2}$ | 5 |`, "",
    String.raw`当 \(x = 3\) 时，$x^2 = 9$。`,
    "$$", String.raw`\sum_{i=1}^{n} i = \frac{n(n+1)}{2}`, "$$",
    String.raw`\[\sqrt{a^2 + b^2} = c\]`,
  ].join("\n");
  await page.getByRole("textbox", { name: "Message" }).fill("Show $x^2$");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const math = page.locator(".line.answer .message-text.markdown").filter({ has: page.locator("math") }).last();
  await math.waitFor();
  assert.equal(await math.locator("a").first().textContent(), "#13246 — [Tracking] Title");
  assert.equal((await math.locator("li").first().innerText()).trim(), "#13170 [1/2] Title");
  assert.equal(await math.locator("a math, li math").count(), 0);
  assert.equal(await math.locator("math").count(), 6);
  assert.equal(await math.locator("math[display=block]").count(), 2);
  assert.equal(await math.locator("td math").count(), 2);
  assert.equal(await math.locator("td").count(), 6);
  assert.equal(await math.locator("td").nth(2).evaluate(cell => getComputedStyle(cell).textAlign), "right");
  assert.equal(await math.locator("td").nth(1).evaluate(cell => getComputedStyle(cell).textAlign), "center");
  assert.equal(await page.locator(".line.own math").count(), 0);
  for (const width of [1100, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const dimensions = await math.evaluate(node => ({
      overflow: Math.max(document.documentElement.scrollWidth - innerWidth, node.scrollWidth - node.clientWidth),
      equations: [...node.querySelectorAll("math")].every(el => el.getBoundingClientRect().height > 0),
      fraction: node.querySelector(".md-equation mfrac").getBoundingClientRect().height,
    }));
    assert(dimensions.overflow <= 1 && dimensions.equations && dimensions.fraction > 18, JSON.stringify(dimensions));
  }
  await page.reload();
  await math.locator(".md-equation msqrt").waitFor();
  assert.equal(await math.locator("td math").count(), 2);
  assert.deepEqual(pageErrors, []);
});
