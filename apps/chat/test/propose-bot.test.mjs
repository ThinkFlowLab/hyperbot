import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";
import { proposeBotTool } from "@hyperbot/contracts";
import { actionCard } from "@hyperbot/local-app/actions";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

test("propose_bot actionCard renders editable preview fields with all available tools and HTML escaping", () => {
  const card = actionCard({
    id: "act-1",
    runId: "run-1",
    botId: "bot-1",
    kind: "clarification",
    status: "pending",
    toolName: proposeBotTool,
    parameters: { name: '<b>Omni</b> "Bot"', instructions: "Use <script> safely." },
    expiresAt: "2099-01-01T00:00:00.000Z",
    resolution: null,
  }, "Assistant", { availableTools: ["ask_user", "save_text_artifact", "get_utc_time", "computer_use", "computer_request_takeover"], allowPersonalCapture: true });

  assert.match(card, /class="propose-bot-form" data-id="act-1"/);
  assert.ok(!card.includes("<b>Omni</b>"));
  assert.ok(card.includes("&lt;b&gt;Omni&lt;/b&gt;"));
  assert.match(card, /name="enabledTools" value="ask_user" checked/);
  assert.match(card, /name="enabledTools" value="save_text_artifact" checked/);
  assert.match(card, /name="enabledTools" value="get_utc_time" checked/);
  assert.match(card, /name="enabledTools" value="computer_use" checked/);
  assert.match(card, /name="enabledTools" value="computer_request_takeover" checked/);
  assert.match(card, /name="personalCapture" checked/);
  assert.match(card, /Create Bot<\/button>/);
  assert.match(card, /data-decision="deny">Decline<\/button>/);
});

test("Bot proposals preserve explicit tool choices and the Chat opt-out", () => {
  const availableTools = ["ask_user", "get_utc_time", "computer_use"];
  function selected(parameters, preselectTools = true) {
    const card = actionCard({ id: "proposal", toolName: proposeBotTool, parameters }, "Helper",
      { availableTools, preselectTools });
    return [...card.matchAll(/name="enabledTools" value="([^"]+)" checked/g)].map(match => match[1]);
  }
  assert.deepEqual(selected({}, false), []);
  assert.deepEqual(selected({ enabledTools: [] }), []);
  assert.deepEqual(selected({ enabledTools: ["get_utc_time"] }), ["get_utc_time"]);
  assert.deepEqual(selected({ enabledTools: ["ask_user", "computer_shell"] }), ["ask_user"]);
});

test("Chat UI renders editable propose_bot card, preserves edits across re-renders, creates Bot, and supports Decline", { timeout: 45_000 }, async (t) => {
  const token = randomUUID();
  const store = new Store(":memory:");
  const api = createApi({
    store,
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    logger: false,
    runtime: {
      async execute({ runId, input }) {
        if (input.includes("create")) {
          return {
            protocol: 1,
            runId,
            continuation: "propose",
            tools: [{
              name: proposeBotTool,
              callId: "call-" + runId,
              interruptId: "call-" + runId,
              parameters: {
                name: "vllm-omni expert",
                instructions: "Initial prompt.",
                enabledTools: ["ask_user"],
                personalCapture: true,
              },
            }],
          };
        }
        return { protocol: 1, runId, output: "Done" };
      },
      async resume(runId, _continuation, [result]) {
        return { protocol: 1, runId, output: "Result: " + result.content };
      },
    },
  });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(baseUrl, token);
  await client.createBot("Main Helper", "Help the user.", { enabledTools: ["ask_user"] });

  const accessKey = randomUUID();
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const chatUrl = await chat.listen({ host: "127.0.0.1", port: 0 });

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);

  await page.goto(chatUrl);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Main Helper", exact: true, level: 1 }).waitFor();

  // Trigger propose_bot in private chat
  await page.locator("#message-text").fill("Please create a vllm-omni expert bot");
  await page.getByRole("button", { name: "Send" }).click();

  const card = page.locator(".propose-bot-card");
  await card.waitFor();
  const nameInput = card.locator('input[name="name"]');
  const instructionsInput = card.locator('textarea[name="instructions"]');
  assert.equal(await nameInput.inputValue(), "vllm-omni expert");
  assert.equal(await instructionsInput.inputValue(), "Initial prompt.");

  // Edit fields in the preview card
  await nameInput.fill("vLLM-Omni Pro");
  await instructionsInput.fill("Expert on vLLM-Omni serving, multimodal pipelines, and CUDA kernels.");
  await card.locator('input[name="enabledTools"][value="get_utc_time"]').check();
  await instructionsInput.blur();

  // Trigger a background re-render (resize + focus change) and verify edits persist
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.waitForTimeout(200);
  assert.equal(await nameInput.inputValue(), "vLLM-Omni Pro");
  assert.equal(await instructionsInput.inputValue(), "Expert on vLLM-Omni serving, multimodal pipelines, and CUDA kernels.");
  assert.equal(await card.locator('input[name="enabledTools"][value="get_utc_time"]').isChecked(), true);

  // Distinguish an unsubmitted form, a rejected decision and a stale card.
  async function submitProposal(button, decision) {
    const id = await card.getAttribute("data-action-id");
    assert.ok(id);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === "POST"
        && new URL(r.url()).pathname === `/api/actions/${encodeURIComponent(id)}`),
      card.getByRole("button", { name: button, exact: true }).click(),
    ]);
    assert.equal(response.request().postDataJSON().decision, decision);
    assert.ok(response.ok(), `${button} returned HTTP ${response.status()}`);
    await card.waitFor({ state: "detached" });
  }
  await submitProposal("Create Bot", "create_bot");

  // Verify new Bot appears immediately in the sidebar
  await page.locator("#nav-items").getByText("vLLM-Omni Pro", { exact: true }).waitFor();
  const bots = await client.listBots();
  const created = bots.find((b) => b.name === "vLLM-Omni Pro");
  assert.ok(created, "Created Bot should exist in store");
  assert.equal(created.instructions, "Expert on vLLM-Omni serving, multimodal pipelines, and CUDA kernels.");
  const createdTools = (await client.listBotTools(created.id)).filter((tool) => tool.enabled).map((tool) => tool.name).sort();
  assert.deepEqual(createdTools, ["ask_user", "get_utc_time"]);

  // Second proposal: Decline should create nothing
  await page.locator("#message-text").fill("Please create another bot");
  await page.getByRole("button", { name: "Send" }).click();
  await card.waitFor();
  await submitProposal("Decline", "deny");
  assert.equal((await client.listBots()).length, 2);
});
