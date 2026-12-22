import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { ToolRegistry } from "../../../packages/execution/dist/tools.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { FileArtifactStore } from "../../../packages/persistence/dist/artifacts.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { fetchPages, pageTool } from "../../../packages/web-search/dist/page-tool.js";
import { ResearchSessions } from "../../../packages/web-search/dist/research-progress.js";
import { testDirectory } from "../../../tests/support/process.mjs";
import { createChatApp } from "../dist/server.js";

test("Chat collapses batch sources and keeps a same-name deliverable visible", { timeout: 30000 }, async t => {
  const store = new Store(":memory:");
  const token = "chat-source-files-admin";
  const accessKey = "chat-source-files-access";
  const progress = new ResearchSessions();
  const base = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    artifacts: new FileArtifactStore(await testDirectory(t, "chat-sources-")),
    tools: new ToolRegistry([{
      definitions: () => [pageTool, { ...pageTool, name: "export_report" }],
      async execute(name, parameters, { signal, runId }) {
        if (name === "export_report") return { content: "Saved", artifact: {
          name: "web-pages.json", mediaType: "text/plain", text: '{"answer":42}' } };
        // Older versions also attached batches in which every read failed.
        if (parameters.urls[0].endsWith("/1")) return {
          content: JSON.stringify({ pages: [{ status: "unavailable" }] }),
          artifact: { name: "web-pages.json", mediaType: "text/plain", text: '[{"status":"unavailable"}]' },
        };
        return fetchPages(async url => ({ status: "ok", url, title: "Test", text: "Evidence", truncated: false }),
          progress.forRun(runId), 10, parameters, signal);
      },
    }]),
    runtime: {
      async execute({ runId, input }) {
        const tools = input === "Sources only" ? ["fetch_webpage"] : ["fetch_webpage", "fetch_webpage", "export_report"];
        return { protocol: 1, runId, continuation: "batch", tools: tools
          .map((name, i) => ({ name, interruptId: "read-" + i, callId: "call-" + i,
            parameters: { urls: ["https://example.test/" + i] } })) };
      },
      async resume(runId) { return { protocol: 1, runId, output: "Research complete." }; },
    },
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(baseUrl, token);
  const bot = await client.createBot("Reader", "Read sources.", { enabledTools: ["fetch_webpage", "export_report"] });
  const conversation = await client.createConversation(bot.id);
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(await chat.listen({ port: 0, host: "127.0.0.1" }) + "/#bot/" + bot.id + "/" + conversation.id);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Message", { exact: true }).fill("Research");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText("Research complete.", { exact: true }).waitFor();
  const links = page.getByRole("link", { name: "web-pages.json" });
  assert.equal(await links.count(), 1);
  await page.reload();
  await page.getByText("Sources (2)").click();
  assert.equal(await links.count(), 3);
  const sources = page.locator("details").filter({ hasText: "Sources (2)" });
  assert.equal(await sources.getByRole("button", { name: /Reference/ }).count(), 2);
  await sources.getByRole("button", { name: /Preview/ }).first().click();
  const json = await page.locator("#artifact-preview pre:visible").innerText();
  assert.match(json, /\n  \{/);
  assert.equal(JSON.parse(json)[0].untrustedPage.text, "Evidence");
  const reply = (await client.conversationMessages(conversation.id)).at(-1);
  const [good, failed, deliverable] = reply.artifacts;
  const followup = await client.sendMessage(conversation.id, "Review another project.", randomUUID());
  await client.waitForRun(followup.id);
  assert.deepEqual(store.tools.inputArtifacts(followup.id).map(a => a.id), [deliverable.id]);
  const { runs: [quote] } = await client.postMessage(conversation.id,
    { input: "Review these sources.", replyToMessageId: reply.id }, randomUUID());
  await client.waitForRun(quote.id);
  assert.deepEqual(store.tools.inputArtifacts(quote.id).map(a => a.id), [good.id, failed.id, deliverable.id]);
  for (const input of ["vllm-omni", "lgtm"]) {
    const sourceRun = await client.sendMessage(conversation.id, "Sources only", randomUUID());
    await client.waitForRun(sourceRun.id);
    const latest = (await client.conversationMessages(conversation.id)).at(-1);
    assert.deepEqual(latest.sourceArtifactIds, [latest.artifacts[0].id]);
    const next = await client.sendMessage(conversation.id, input, randomUUID());
    await client.waitForRun(next.id);
    assert.deepEqual(store.tools.inputArtifacts(next.id), []);
  }
  const key = randomUUID();
  const inspect = artifactIds => client.postMessage(conversation.id, { input: "Inspect these sources.", artifactIds }, key);
  const { runs: [explicit] } = await inspect([good.id, failed.id]);
  await client.waitForRun(explicit.id);
  assert.deepEqual(store.tools.inputArtifacts(explicit.id).map(a => a.id), [good.id, failed.id].sort());
  assert.equal((await inspect([failed.id, good.id])).runs[0].id, explicit.id);
});

test("approved HTML is a downloadable file and never executes in Chat", { timeout: 25000 }, async t => {
  const store = new Store(":memory:");
  const token = randomUUID(), accessKey = randomUUID();
  const html = '<!doctype html><meta charset="utf-8"><h1>报告</h1><script>window.injected=true</script>';
  const base = createApi({ store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    artifacts: new FileArtifactStore(await testDirectory(t, "chat-html-")),
    runtime: {
      async execute({ runId }) {
        return { protocol: 1, runId, continuation: "file", tools: [{
          name: "save_text_artifact", interruptId: "write", callId: "save",
          parameters: { name: "Report", text: html, format: "html" },
        }] };
      },
      async resume(runId, _, replies) { return { protocol: 1, runId, output: replies[0].ok ? "File attached." : "Save failed." }; },
    },
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ port: 0, host: "127.0.0.1" });
  const client = new HyperbotClient(baseUrl, token);
  const bot = await client.createBot("Writer", "Create files.", { enabledTools: ["save_text_artifact"] });
  const conversation = await client.createConversation(bot.id);
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(await chat.listen({ port: 0, host: "127.0.0.1" }) + "/#bot/" + bot.id + "/" + conversation.id);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Message", { exact: true }).fill("Save my HTML report.");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("button", { name: "Allow once" }).click();
  await page.getByText("File attached.", { exact: true }).waitFor();
  const link = page.getByRole("link", { name: "Report.html" });
  const response = await page.request.get(new URL(await link.getAttribute("href"), page.url()).href);
  assert.match(response.headers()["content-disposition"], /^attachment;/);
  assert.equal(response.headers()["x-content-type-options"], "nosniff");
  assert.match(response.headers()["content-type"], /^application\/octet-stream/);
  assert.equal(await response.text(), html);
  assert.equal(await page.getByRole("button", { name: "Preview Report.html" }).count(), 0);
  const downloaded = page.waitForEvent("download");
  await link.click();
  assert.equal((await downloaded).suggestedFilename(), "Report.html");
  assert.equal(await page.evaluate(() => window.injected), undefined);
});
