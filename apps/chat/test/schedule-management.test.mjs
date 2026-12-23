import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { replyToModelCatalog, modelReply } from "../../../tests/support/openai.mjs";
import { launchStack, testDirectory } from "../../../tests/support/process.mjs";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-sched-ui-owner-fixture";
const workerToken = "hyperbot-sched-ui-worker-fixture";
const accessKey = "hyperbot-sched-ui-access-fixture";

function startModel(t) {
  const server = createServer(async (request, response) => {
    if (replyToModelCatalog(request, response)) return;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    modelReply(response, body, { role: "assistant", content: "Acknowledged." }, { id: "sched-ui", model: body.model });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve(`http://127.0.0.1:${server.address().port}/v1`)));
}

test("Automations panel supports Set up in chat, automatic destination discovery, schedule editing, and confirmed deletion", { timeout: 60_000 }, async (t) => {
  const modelBase = await startModel(t);
  const directory = await testDirectory(t, "hyperbot-chat-sched-");
  const { client: admin, server } = await launchStack(t, {
    model: { name: "sched-ui-fixture", url: modelBase, key: "test-key" },
    database: join(directory, "hyperbot.db"),
    profile: "application",
    tokens: { api: adminToken, worker: workerToken },
  });
  const baseUrl = server.address;
  const user = await admin.createUser("Schedule Tester");
  const entry = await admin.createApplication("Schedule UI Test", ["bots", "groups"]);
  const credential = await admin.issueAppCredential(entry.id, user.id);
  const client = new HyperbotClient(baseUrl, credential);

  const bot = await client.createBot("Atlas", "Manage scheduled tasks.");
  await client.setBotTimeZone(bot.id, "Asia/Tokyo");
  const privateConv = await client.createConversation(bot.id);
  const group = await client.createGroup("Briefing Room");
  await client.addGroupMember(group.id, "bot", bot.id);

  const chat = createChatApp({ baseUrl, accessKey, credential });
  t.after(() => chat.close());
  const chatUrl = await chat.listen({ port: 0, host: "127.0.0.1" });

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto(chatUrl);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Automations", exact: true }).waitFor();

  // 1. Empty state shows "Set up in chat"; clicking it opens the Bot's chat and prefills composer
  await page.getByRole("button", { name: "Automations", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Automations" });
  await panel.getByText("No schedules yet.", { exact: true }).waitFor();
  const setupButton = panel.getByRole("button", { name: "Set up in chat", exact: true });
  await setupButton.waitFor();
  await setupButton.click();
  await panel.waitFor({ state: "hidden" });

  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.waitFor();
  await page.waitForFunction(() => /scheduled task/i.test(document.querySelector("#message-text")?.value ?? ""));
  assert.match(await composer.inputValue(), /scheduled task/i);

  // 2. Opening "New schedule" with Bot already selected automatically populates "Deliver to"
  //    with both the Bot's private conversation and eligible group (without touching Run Bot!)
  await page.getByRole("button", { name: "Automations", exact: true }).click();
  await panel.getByText("New schedule", { exact: true }).click();
  const newForm = panel.locator("#new-schedule");
  await page.setViewportSize({ width: 375, height: 640 });
  const create = newForm.getByRole("button", { name: "Create schedule", exact: true });
  await create.waitFor();
  const onScreen = el => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  };
  assert(await create.evaluate(onScreen));
  const view = panel.locator("[data-automation-view]");
  await view.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert(await panel.getByRole("tab", { name: "Schedules" }).evaluate(onScreen));
  await panel.getByRole("tab", { name: "Webhooks" }).click();
  assert.equal(await view.evaluate(el => el.scrollTop), 0);
  await panel.getByRole("tab", { name: "Schedules" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });
  const botSelect = newForm.getByLabel("Run Bot");
  const destSelect = newForm.getByLabel("Deliver to");
  assert.equal(await botSelect.inputValue(), bot.id);

  // Wait until Deliver to is enabled and populated with both private conversation and group
  await page.waitForFunction(
    ({ convValue, groupValue }) => {
      const select = document.querySelector('#new-schedule select[name="destination"]');
      if (!select || select.disabled) return false;
      const values = [...select.options].map((option) => option.value);
      return values.includes(convValue) && values.includes(groupValue);
    },
    { convValue: `private:${privateConv.id}`, groupValue: `group:${group.id}` },
  );

  // Create a schedule targeting the private conversation
  await newForm.getByLabel("Name", { exact: true }).fill("Daily standup");
  await destSelect.selectOption(`private:${privateConv.id}`);
  await page.waitForFunction(() => document.querySelector('#new-schedule input[name="timeZone"]').value === "Asia/Tokyo");
  await newForm.getByLabel("Time zone").fill("Europe/Paris");
  await newForm.getByLabel("Task instructions").fill("Summarize standup notes");
  await newForm.getByLabel("Start time").fill("2099-05-10T09:00");
  await newForm.getByLabel("Repeat").selectOption("daily");
  await newForm.getByRole("button", { name: "Create schedule", exact: true }).click();

  // 3. Verify schedule row displays Next run, latest result, Pause, Run now, Edit, Delete, Run history, Open destination chat
  const row = panel.locator("li[data-schedule-row]").filter({ hasText: "Daily standup" });
  await row.waitFor();
  assert.equal((await client.listSchedules())[0].timeZone, "Europe/Paris");
  await row.locator("[data-next-run]").getByText(/Next run ·/).waitFor();
  await row.locator("[data-latest-result]").getByText("No runs yet", { exact: true }).waitFor();
  await row.getByRole("button", { name: "Pause", exact: true }).waitFor();
  await row.getByRole("button", { name: "Run now", exact: true }).waitFor();
  await row.getByRole("button", { name: "Edit", exact: true }).waitFor();
  await row.getByRole("button", { name: "Delete", exact: true }).waitFor();
  await row.getByRole("button", { name: "Run history", exact: true }).waitFor();
  await row.getByRole("button", { name: "Open destination chat", exact: true }).waitFor();

  // 4. Edit the schedule (name, instructions, cadence, start time, and switch destination to group)
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const editForm = row.locator("form.schedule-edit-form");
  await editForm.waitFor();
  await page.waitForFunction(
    ({ convValue, groupValue }) => {
      const select = document.querySelector('form.schedule-edit-form select[name="destination"]');
      if (!select || select.disabled) return false;
      const values = [...select.options].map((option) => option.value);
      return select.value === convValue && values.includes(groupValue);
    },
    { convValue: `private:${privateConv.id}`, groupValue: `group:${group.id}` },
  );

  await editForm.getByLabel("Name", { exact: true }).fill("Weekday briefing");
  await editForm.getByLabel("Deliver to").selectOption(`group:${group.id}`);
  await editForm.getByLabel("Task instructions").fill("Post the weekday briefing");
  await editForm.getByLabel("Start time").fill("2099-05-11T08:30");
  await editForm.getByLabel("Repeat").selectOption("weekdays");
  await editForm.getByRole("button", { name: "Save changes", exact: true }).click();

  const updatedRow = panel.locator("li[data-schedule-row]").filter({ hasText: "Weekday briefing" });
  await updatedRow.waitFor();
  await updatedRow.getByText(/Briefing Room/).waitFor();
  await updatedRow.getByText(/Weekdays/).waitFor();

  const saved = await client.listSchedules();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, "Weekday briefing");
  assert.equal(saved[0].instruction, "Post the weekday briefing");
  assert.equal(saved[0].cadence, "weekdays");
  assert.equal(saved[0].groupId, group.id);
  assert.equal(saved[0].conversationId, null);

  // 5. Delete requires confirmation: Cancel keeps schedule, Confirm delete removes it
  await updatedRow.getByRole("button", { name: "Delete", exact: true }).click();
  const confirmBox = updatedRow.locator("[data-schedule-delete-confirm]");
  await confirmBox.waitFor();
  await confirmBox.getByRole("button", { name: "Cancel", exact: true }).click();
  await confirmBox.waitFor({ state: "hidden" });
  assert.equal((await client.listSchedules()).length, 1);

  await updatedRow.getByRole("button", { name: "Delete", exact: true }).click();
  await confirmBox.getByRole("button", { name: "Confirm delete", exact: true }).click();
  await panel.getByText("No schedules yet.", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Set up in chat", exact: true }).waitFor();
  assert.deepEqual(await client.listSchedules(), []);
});
