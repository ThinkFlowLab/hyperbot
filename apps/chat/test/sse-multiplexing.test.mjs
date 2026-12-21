import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { chromium } from "playwright";
import { replyToModelCatalog, modelReply } from "../../../tests/support/openai.mjs";
import { launchStack, testDirectory } from "../../../tests/support/process.mjs";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-sse-owner-fixture";
const workerToken = "hyperbot-sse-worker-fixture";
const accessKey = "hyperbot-sse-access-fixture";

function startEchoModel(t) {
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
        { id: "group", model: "sse-fixture" });
      return;
    }
    const system = messages.find(({ role }) => role === "system")?.content ?? "";
    const current = messages.findLast(({ role, content }) => role === "user" && typeof content === "string")?.content ?? "";
    if (system.startsWith("Write a brief opening line")) {
      modelReply(response, body, { role: "assistant", content: "" }, { id: "opening", model: body.model });
      return;
    }
    let prompt = current;
    if (prompt.startsWith("{")) {
      try { prompt = JSON.parse(prompt).current_request ?? prompt; } catch { /* plain text */ }
    }
    modelReply(response, body, { role: "assistant", content: `Ack: ${prompt}` },
      { id: "reply", model: "sse-fixture", usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve(`http://127.0.0.1:${server.address().port}/v1`)));
}

async function sendMessage(page, text) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send", exact: false }).click();
}

test("Chat shares a single multiplexed SSE connection across 5 tabs without HTTP/1.1 exhaustion or thread-switch leaks", { timeout: 60_000 }, async (t) => {
  const modelBase = await startEchoModel(t);
  const directory = await testDirectory(t, "hyperbot-chat-sse-");
  const { client: admin, server } = await launchStack(t, {
    model: { name: "sse-fixture", url: modelBase, key: "test-key" },
    database: join(directory, "hyperbot.db"),
    profile: "application",
    tokens: { api: adminToken, worker: workerToken },
  });
  const baseUrl = server.address;
  const user = await admin.createUser("SSE Tester");
  const entry = await admin.createApplication("Chat SSE Test", ["bots", "groups"]);
  const credential = await admin.issueAppCredential(entry.id, user.id);
  const client = new HyperbotClient(baseUrl, credential);

  const botA = await client.createBot("Alpha", "Reply concisely.");
  const botB = await client.createBot("Beta", "Reply concisely.");
  const convA = await client.createConversation(botA.id);
  const convB = await client.createConversation(botB.id);
  const group = await client.createGroup("Team Room");
  await client.addGroupMember(group.id, "bot", botA.id);

  const chat = createChatApp({ baseUrl, accessKey, credential });
  let activeSse = 0;
  let peakSse = 0;
  let legacySseRequests = 0;
  chat.addHook("onRequest", async (request, reply) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    if (pathname === "/api/events/stream" || pathname.endsWith("/events")) {
      if (pathname !== "/api/events/stream") legacySseRequests += 1;
      activeSse += 1;
      if (activeSse > peakSse) peakSse = activeSse;
      reply.raw.once("close", () => { activeSse -= 1; });
    }
  });
  t.after(() => chat.close());
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  t.after(() => context.close());

  // Sign in on Tab 1 (Alpha).
  const tab1 = await context.newPage();
  tab1.setDefaultTimeout(10_000);
  await tab1.goto(`${website}/#bot/${botA.id}/${convA.id}`);
  await tab1.getByLabel("Access key").fill(accessKey);
  await tab1.getByRole("button", { name: "Continue" }).click();
  await tab1.locator('#connection-state[data-status="connected"]').waitFor();

  // Open 4 additional tabs (total 5 tabs) across different bots, groups, and shared conversations.
  const urls = [
    `${website}/#bot/${botB.id}/${convB.id}`,
    `${website}/#group/${group.id}`,
    `${website}/#bot/${botA.id}/${convA.id}`,
    `${website}/#bot/${botB.id}/${convB.id}`,
  ];
  const tabs = [tab1];
  for (const url of urls) {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    tabs.push(page);
  }
  const [ , tab2, tab3, tab4, tab5 ] = tabs;

  // All 5 tabs must reach Connected without getting stuck on Connecting / Loading conversation.
  await Promise.all(tabs.map((page) => page.locator('#connection-state[data-status="connected"]').waitFor()));
  await sleep(150);

  // Never opened legacy per-channel SSE streams, and active SSE connections stay at 1 (well below 6).
  assert.equal(legacySseRequests, 0, "Chat UI should use the multiplexed SSE endpoint");
  assert.equal(activeSse, 1, `Expected 1 shared SSE connection across 5 tabs, got ${activeSse}`);
  assert.ok(peakSse <= 3, `Expected peak SSE connections well below Chromium's 6-connection cap, got ${peakSse}`);

  // Sending messages works without fetch() starvation and delivers live updates to both matching tabs.
  await sendMessage(tab1, "hello from alpha");
  await Promise.all([tab1, tab4].map((page) => page.getByText("Ack: hello from alpha", { exact: true }).waitFor()));

  await sendMessage(tab2, "hello from beta");
  await Promise.all([tab2, tab5].map((page) => page.getByText("Ack: hello from beta", { exact: true }).waitFor()));

  // Repeatedly switching threads in Tab 3 must not leak SSE connections.
  for (let i = 0; i < 6; i++) {
    await tab3.getByRole("button", { name: "Alpha", exact: true }).click();
    await tab3.getByRole("heading", { name: "Alpha", exact: true, level: 1 }).waitFor();
    await tab3.getByRole("button", { name: "Beta", exact: true }).click();
    await tab3.getByRole("heading", { name: "Beta", exact: true, level: 1 }).waitFor();
    await tab3.getByRole("button", { name: "Team Room", exact: true }).click();
    await tab3.getByRole("heading", { name: "Team Room", exact: true, level: 1 }).waitFor();
  }
  await sleep(150);
  assert.equal(activeSse, 1, `Expected 1 SSE connection after repeated thread switching, got ${activeSse}`);

  // Closing the leader tab (Tab 1) triggers automatic failover so Tab 4 still receives live replies.
  await tab1.close();
  await sleep(250);
  assert.equal(activeSse, 1, `Expected 1 SSE connection after leader failover, got ${activeSse}`);

  await sendMessage(tab4, "after leader close");
  await tab4.getByText("Ack: after leader close", { exact: true }).waitFor();
  assert.equal(activeSse, 1);
});
