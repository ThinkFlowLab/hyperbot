// Browser regression test for issue #804: Interrupted card shows expired approval payload preview, Copy button, and "Request approval again".
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { ToolRegistry } from "../../../packages/execution/dist/tools.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-expired-ui-owner";
const accessKey = "hyperbot-expired-ui-access";

const draftedBody = "Reviewed all 16 files.\n\nLooks good to merge!";
const savedParams = {
  slug: "GITHUB_CREATE_AN_ISSUE_COMMENT",
  arguments: {
    owner: "ThinkFlowLab",
    repo: "hyperbot",
    issue_number: 804,
    body: draftedBody,
  },
};

test("Interrupted card renders expired approval payload preview, copies payload, and reopens approval on click", async (t) => {
  const store = new Store(":memory:");
  let readCalls = 0;
  let writeCalls = 0;
  const readDef = {
    name: "fetch_pr",
    version: "1",
    description: "Read PR",
    effect: "read",
    parameters: { type: "object", properties: { pr: { type: "number" } }, required: ["pr"], additionalProperties: false },
  };
  const writeDef = {
    name: "use_github_tool",
    version: "1",
    description: "GitHub connector tool",
    effect: "write",
    parameters: {
      type: "object",
      properties: { slug: { type: "string" }, arguments: { type: "object" } },
      required: ["slug", "arguments"],
      additionalProperties: false,
    },
  };

  const base = createApi({
    store,
    token: adminToken,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    runtime: {
      execute: async ({ runId }) => ({
        protocol: 1,
        runId,
        continuation: "c1c1c1c1",
        tools: [{ interruptId: "r-1", callId: "cr-1", name: "fetch_pr", parameters: { pr: 804 } }],
      }),
      resume: async (runId, continuation) => {
        if (continuation === "c1c1c1c1") {
          return {
            protocol: 1,
            runId,
            continuation: "c2c2c2c2",
            tools: [{ interruptId: "w-1", callId: "cw-1", name: "use_github_tool", parameters: savedParams }],
          };
        }
        return { protocol: 1, runId, output: "Review comment posted." };
      },
    },
    tools: new ToolRegistry([{
      definitions: () => [readDef, writeDef],
      async execute(name) {
        if (name === "fetch_pr") {
          readCalls++;
          return { content: "ok" };
        }
        if (name === "use_github_tool") {
          writeCalls++;
          return { content: "commented" };
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    }]),
  });
  t.after(() => base.close());
  const address = await base.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, adminToken);
  const bot = await admin.createBot("Reviewer", "Review PRs.");
  await admin.setBotTool(bot.id, "fetch_pr", true);
  await admin.setBotTool(bot.id, "use_github_tool", true);
  const conversation = await admin.createConversation(bot.id);

  const chat = createChatApp({ baseUrl: address, credential: adminToken, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto(`${website}/#bot/${bot.id}/${conversation.id}`);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("Review PR #804 and post a comment");
  await page.getByRole("button", { name: "Send", exact: false }).click();

  // Wait for the initial approval card to appear.
  await page.getByRole("button", { name: "Allow once" }).waitFor({ state: "visible" });
  assert.equal(readCalls, 1);
  assert.equal(writeCalls, 0);

  // Expire the approval pause on the server.
  store.expireToolPauses(Date.now() + 30 * 60_000);

  // Interrupted card should render the expired approval payload preview, Copy button, and "Request approval again" alongside "Edit and retry".
  const expiredCard = page.locator(".expired-approval-card");
  await expiredCard.waitFor({ state: "visible" });
  await assert.doesNotReject(() => expiredCard.getByText("use_github_tool").waitFor({ state: "visible" }));
  await assert.doesNotReject(() => expiredCard.getByText("ThinkFlowLab").waitFor({ state: "visible" }));
  await assert.doesNotReject(() => expiredCard.getByText("Reviewed all 16 files.").waitFor({ state: "visible" }));

  const requestAgain = page.getByRole("button", { name: "Request approval again" });
  const editRetry = page.getByRole("button", { name: "Edit and retry" });
  await requestAgain.waitFor({ state: "visible" });
  await editRetry.waitFor({ state: "visible" });

  // Clicking Copy copies the saved payload to clipboard.
  await expiredCard.getByRole("button", { name: "Copy saved payload" }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied, draftedBody);

  // Clicking "Request approval again" restores the live approval card without executing the write or re-running reads.
  await requestAgain.click();
  const allowBtn = page.getByRole("button", { name: "Allow once" });
  await allowBtn.waitFor({ state: "visible" });
  assert.equal(readCalls, 1);
  assert.equal(writeCalls, 0);

  // Approving executes the saved write tool call and finishes the run.
  await allowBtn.click();
  await page.getByText("Review comment posted.").waitFor({ state: "visible" });
  assert.equal(readCalls, 1);
  assert.equal(writeCalls, 1);
  assert.deepEqual(pageErrors, []);
});
