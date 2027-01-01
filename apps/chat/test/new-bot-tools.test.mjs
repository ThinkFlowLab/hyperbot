import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";
import { launchStack } from "../../../tests/support/process.mjs";
import { createChatApp } from "../dist/server.js";
import { createDesktopTestApi } from "../../../tests/support/computer-lifecycle.mjs";
import { ComputerManager } from "../../../packages/execution/dist/computers.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";

test("New Bot enables all available tools by default and supports explicit opt-out", { timeout: 60000 }, async t => {
  const credential = randomUUID();
  const { client, server } = await launchStack(t, {
    database: ":memory:", profile: "examples/full-local.profile.json", tokens: { api: credential },
    model: { name: "fixture", url: "http://127.0.0.1:1/v1" }, env: { server: { DEEPSEEK_API_KEY: "fixture" } },
  });
  const availableTools = [...new Set((await client.capabilities()).botTools ?? [])].sort();
  assert.ok(availableTools.includes("web_search"));
  assert.ok(availableTools.includes("get_utc_time"));
  assert.ok(availableTools.includes("generate_pptx"));
  assert.ok(availableTools.includes("generate_xlsx"));
  assert.ok(availableTools.includes("generate_docx"));
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());

  for (const preselectTools of [undefined, false]) {
    const expectChecked = preselectTools !== false;
    const accessKey = randomUUID();
    const chat = createChatApp({
      baseUrl: server.address, credential, accessKey,
      ...(preselectTools !== undefined ? { preselectTools } : {}),
    });
    t.after(() => chat.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(7500);
    await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
    const key = page.getByLabel("Access key");
    await key.fill(accessKey);
    await page.getByRole("button", { name: "Show", exact: true }).click();
    assert.equal(await key.getAttribute("type"), "text");
    await page.getByRole("button", { name: "Hide", exact: true }).click();
    assert.equal(await key.getAttribute("type"), "password");
    await page.getByRole("button", { name: "Continue" }).click();

    if (expectChecked) {
      // Creating a Bot without opening Customize enables all available tools automatically.
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.getByRole("menuitem", { name: "New Bot" }).click();
      const quickForm = page.getByRole("dialog", { name: "New Bot" });
      await quickForm.getByLabel("Name").fill("DefaultAll");
      await quickForm.getByRole("button", { name: "Create and chat" }).click();
      await page.getByRole("heading", { name: "DefaultAll", exact: true, level: 1 }).waitFor();
      const quickBot = (await client.listBots()).find(b => b.name === "DefaultAll");
      const quickEnabled = (await client.listBotTools(quickBot.id)).filter(tool => tool.enabled).map(tool => tool.name).sort();
      assert.deepEqual(quickEnabled, availableTools);
    }

    await page.getByRole("button", { name: "Create", exact: true }).click();
    await page.getByRole("menuitem", { name: "New Bot" }).click();
    await page.setViewportSize({ width: 390, height: 720 });
    const form = page.getByRole("dialog", { name: "New Bot" });
    const name = expectChecked ? "Reader" : "Private";
    await form.getByLabel("Name").fill(name);
    await form.getByText("Customize instructions & tools").click();
    await form.getByLabel("Bot instructions").fill("Help me.");
    assert.equal(await form.getByLabel("Search the web").isChecked(), expectChecked);
    assert.equal(await form.getByLabel("Read public webpages").isChecked(), expectChecked);
    assert.equal(await form.getByLabel("Create a PowerPoint file").isChecked(), expectChecked);
    assert.equal(await form.getByLabel("Create an Excel workbook").isChecked(), expectChecked);
    assert.equal(await form.getByLabel("Create a Word document").isChecked(), expectChecked);
    const preset = label => form.getByRole("button", { name: label, exact: true });
    await preset("Basics").click();
    assert.deepEqual(await form.locator('[name=tool]:checked').evaluateAll(nodes => nodes.map(n => n.value)),
      ["ask_user", "save_text_artifact"]);
    await form.getByText("2 selected").waitFor();
    await preset(expectChecked ? "All listed" : "None").click();
    await form.getByLabel("Search the web").uncheck();
    if (expectChecked) assert.equal(await preset("All listed").getAttribute("aria-pressed"), "false");
    assert.equal(await form.getByLabel("Name").inputValue(), name);
    assert(await form.evaluate(el => el.scrollWidth === el.clientWidth));
    await form.getByRole("button", { name: "Create and chat" }).click();
    await page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
    const bot = (await client.listBots()).find(b => b.name === name);
    const enabled = (await client.listBotTools(bot.id)).filter(tool => tool.enabled).map(tool => tool.name).sort();
    assert.deepEqual(enabled, expectChecked ? availableTools.filter(tool => tool !== "web_search") : []);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Tools", exact: true }).click();
    const search = page.getByLabel("Find a tool");
    await search.fill("web_search");
    assert.equal(await page.getByLabel(/Search the web/).isChecked(), false);
    await search.fill("Read public webpages");
    assert.equal(await page.getByLabel(/Read public webpages/).isChecked(), expectChecked);
    await page.close();
  }
});

test("New Bot offers desktop tools only to Chat clients with Computer access", async t => {
  const token = randomUUID();
  const store = new Store(":memory:");
  const api = await createDesktopTestApi({
    store, token, runtime: {}, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    computers: new ComputerManager(store, {
      width: 1024, height: 768, running: async () => [], computerUse: async () => "unused",
    }),
  });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(baseUrl, token);
  const user = await admin.createUser("Owner");
  for (const withComputer of [true, false]) {
    const app = await admin.createApplication("Chat " + withComputer, withComputer ? ["bots", "computers"] : ["bots"]);
    const credential = await admin.issueAppCredential(app.id, user.id);
    const accessKey = randomUUID();
    const chat = createChatApp({ baseUrl, credential, accessKey });
    t.after(() => chat.close());
    const origin = await chat.listen({ host: "127.0.0.1", port: 0 });
    const signIn = await fetch(origin + "/api/sign-in", {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ key: accessKey }),
    });
    assert.equal(signIn.status, 204);
    const cookie = signIn.headers.get("set-cookie").split(";")[0];
    const response = await fetch(origin + "/api/overview", { headers: { cookie } });
    assert.equal(response.status, 200);
    const { starterTools, preselectTools } = await response.json();
    assert.equal(preselectTools, true);
    assert.ok(starterTools.includes("get_utc_time"));
    assert.equal(starterTools.includes("computer_use"), withComputer);
    assert.equal(starterTools.includes("computer_request_takeover"), withComputer);
  }
});
