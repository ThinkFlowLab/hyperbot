import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

test("group settings sync renames, restrict edits to the owner and isolate decisions", async t => {
  const store = new Store(":memory:", undefined, undefined, { scopedGroupMemory: true });
  const token = randomUUID();
  const app = createApi({ store, token, compressor: new RecentTurns(), memories: store, logger: false,
    retriever: new KeywordMemories(), runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "OK" }; } } });
  t.after(() => app.close());
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  store.configureMemoryCapture({ id: "capture", version: "1" }, true);
  const admin = new HyperbotClient(baseUrl, token);
  const application = await admin.createApplication("Chat", ["bots", "groups"]);
  const owner = await admin.createUser("Dana"), member = await admin.createUser("Alex");
  const credential = await admin.issueAppCredential(application.id, owner.id);
  const other = await admin.issueAppCredential(application.id, member.id);
  const client = new HyperbotClient(baseUrl, credential), peer = new HyperbotClient(baseUrl, other);
  const bot = await client.createBot("Guide", "Assist");
  const room = await client.createGroup("Design"), second = await client.createGroup("Planning");
  for (const group of [room, second]) await client.addGroupMember(group.id, "bot", bot.id);
  await assert.rejects(peer.groupSettings(room.id), { status: 404 });
  await client.addGroupMember(room.id, "user", member.id);
  await assert.rejects(peer.updateGroupSettings(room.id, { name: "Override" }), { status: 404 });
  for (const edit of [{}, { name: "   " }, { name: "x".repeat(101) }, { learningEnabled: "no" }]) {
    await assert.rejects(client.updateGroupSettings(room.id, edit), { status: 400 });
  }
  const decision = "Use UTC for all release schedules.";
  for (const group of [room, second]) store.addMemory(bot.id, group === room ? decision : "Other group",
    { visibility: "shared" }, { kind: "manual", groupId: group.id, ownership: "group", userId: owner.id, runId: null, actionId: null });
  await client.addMemory(bot.id, "Private note");
  assert.deepEqual((await client.listGroupDecisions(room.id)).map(note => note.text), [decision]);
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const errors = [];
  async function open(key) {
    const accessKey = randomUUID();
    const chat = createChatApp({ baseUrl, credential: key, accessKey });
    t.after(() => chat.close());
    const address = await chat.listen({ host: "127.0.0.1", port: 0 });
    const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1250, height: 840 } });
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(7500);
    await page.goto(address + "/#group/" + room.id);
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.locator('#connection-state[data-status="connected"]').waitFor();
    await page.locator('[data-cmd="group-settings"]').click();
    await page.getByLabel("Group name", { exact: true }).waitFor();
    return page;
  }
  const page = await open(credential), viewer = await open(other);
  const name = page.getByLabel("Group name", { exact: true });
  assert.equal(await viewer.getByLabel("Group name", { exact: true }).isEditable(), false);
  assert.equal(await viewer.locator("#group-profile button").count(), 0);
  assert(await viewer.locator("#mentions-only").isDisabled());
  assert.equal(await viewer.locator("#group-responsibility").count(), 0);
  await page.locator("#mentions-only").check();
  await viewer.locator("#mentions-only:checked").waitFor();
  assert.equal((await peer.groupSettings(room.id)).mentionsOnly, true);
  await page.locator("#group-responsibility input").fill("Research");
  await page.getByRole("button", { name: "Save role" }).click();
  await page.locator("#group-responsibility output").filter({ hasText: "Saved" }).waitFor();
  await viewer.locator("#group-memory-tab").click();
  assert.equal(await viewer.locator("#group-memory input[type=checkbox]").isDisabled(), true);
  assert.equal(await viewer.locator("[data-decisions]").count(), 0);
  await name.fill("   ");
  await page.locator("#group-profile button").click();
  assert.equal(await name.evaluate(el => el.checkValidity()), false);
  const updated = "Design & Research";
  await name.fill("  " + updated + " ");
  await name.press("Enter");
  // The rename event can update both headings before the PATCH response normalizes the owner's input.
  await page.locator("#group-profile output").filter({ hasText: "Saved" }).waitFor();
  for (const p of [page, viewer]) {
    await p.locator(".workspace-name h1").filter({ hasText: updated }).waitFor();
    await p.locator("#nav-items").getByText(updated, { exact: true }).first().waitFor();
    assert.equal(await p.locator("#group-profile input").inputValue(), updated);
  }
  assert.equal((await peer.groupSettings(room.id)).name, updated);
  await page.locator("#group-members-tab").click();
  await page.locator("#group-members .member-list").getByText("Alex").waitFor();
  // An edit in another client must update both open rosters without losing an unfinished invitation.
  await viewer.locator("#group-members-tab").click();
  const row = viewer.locator("#group-members .member-list").getByText("Guide", { exact: true });
  await row.waitFor();
  await viewer.locator("#group-members .member-list").getByText("Research", { exact: true }).waitFor();
  const invite = page.locator("#add-human input");
  await invite.fill("unfinished");
  await client.removeGroupMember(room.id, "bot", bot.id);
  await row.waitFor({ state: "detached" });
  await page.locator("#add-bot select").waitFor();
  assert.equal(await invite.inputValue(), "unfinished");
  await viewer.keyboard.press("Escape");
  await viewer.locator('#workspace-controls [data-cmd="members"]').click();
  await viewer.locator("#sheet .member-list").getByText("Alex").waitFor();
  await client.addGroupMember(room.id, "bot", bot.id);
  await viewer.locator("#sheet .member-list").getByText("Guide", { exact: true }).waitFor();
  await page.locator("#group-members .member-list").getByText("Guide", { exact: true }).waitFor();
  assert.equal(await invite.inputValue(), "unfinished");
  await viewer.keyboard.press("Escape");
  await viewer.locator('[data-cmd="group-settings"]').click();
  await viewer.locator("#group-memory-tab").click();
  await page.locator("#group-memory-tab").click();
  const list = page.locator("[data-decisions]");
  await list.getByText(decision).waitFor();
  assert.equal(await list.locator("li").count(), 1);
  // Another session can save or revoke a decision while the owner is reading the list.
  const later = "Send release notes on Friday.";
  const added = store.addMemory(bot.id, later, { visibility: "shared" }, {
    kind: "manual", groupId: room.id, ownership: "group", userId: owner.id, runId: null, actionId: null,
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await list.getByText(later).waitFor();
  assert.equal(await viewer.locator("[data-decisions]").count(), 0);
  const search = page.getByRole("searchbox", { name: "Search decisions" });
  await search.fill("FRIDAY");
  assert.equal(await list.getByText(decision).isVisible(), false);
  assert.equal(await list.getByText(later).isVisible(), true);
  await client.deleteGroupDecision(room.id, added.id, added.version);
  await page.getByRole("button", { name: "Refresh decisions" }).click();
  await list.getByText(later).waitFor({ state: "detached" });
  await list.getByText("No matching decisions.").waitFor();
  assert.equal(await search.inputValue(), "FRIDAY");
  await search.fill("");
  await list.getByText(decision).waitFor();
  await page.locator("#group-memory input[type=checkbox]").uncheck();
  await page.locator("#group-memory input[type=checkbox]:enabled").waitFor();
  await viewer.locator("#group-memory input[type=checkbox]:not(:checked)").waitFor();
  assert.equal((await peer.groupSettings(room.id)).learningEnabled, false);
  assert.equal((await client.groupSettings(second.id)).learningEnabled, true);
  await page.setViewportSize({ width: 320, height: 640 });
  for (const tab of ["general", "members", "memory"]) {
    await page.locator("#group-" + tab + "-tab").click();
    assert.ok(await page.locator("#sheet").evaluate(el => el.scrollWidth <= el.clientWidth), tab);
  }
  await list.getByText("Revoke").click();
  await page.locator("#confirm-dialog [data-cancel]").click();
  await list.getByText("Revoke").click();
  // A second client edits the decision while the owner is confirming the old revision.
  const [original] = await client.listGroupDecisions(room.id);
  const revised = "Use UTC for deployment windows.";
  store.updateMemory(bot.id, original.id, { text: revised, expectedVersion: original.version },
    { kind: "manual", groupId: room.id, userId: owner.id, runId: null, actionId: null });
  await page.locator("#confirm-dialog [data-confirm]").click();
  await list.getByText(revised).waitFor();
  assert.equal((await client.listGroupDecisions(room.id))[0].version, original.version + 1);
  await list.getByText("Revoke").click();
  await page.locator("#confirm-dialog [data-confirm]").click();
  await list.getByText("No saved decisions yet.").waitFor();
  assert.deepEqual(await client.listGroupDecisions(room.id), []);
  assert.equal((await client.listGroupDecisions(second.id)).length, 1);
  await page.reload();
  await page.locator(".workspace-name h1").filter({ hasText: updated }).waitFor();
  assert.deepEqual(errors, []);
});
