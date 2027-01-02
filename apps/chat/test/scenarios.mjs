import { rgbPng } from "../../../tests/support/png.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

export const scenarios = [];
function scenario(id, title, run, options = {}) { scenarios.push({ id, title, run, ...options }); }
const button = (scope, name) => scope.getByRole("button", { name, exact: typeof name === "string" });
const text = (scope, value) => scope.getByText(value, { exact: typeof value === "string" });
const dialog = (page, name) => page.getByRole("dialog", { name });
const tab = (panel, name) => panel.getByRole("tab", { name, exact: true });
const heading = (page, name) => page.getByRole("heading", { name, exact: true, level: 1 });
const message = (page) => page.getByRole("textbox", { name: "Message" });
const sendButton = (page) => button(page, /^Send/);
const signIn = { signedOut: true };
const narrow = { viewport: { width: 390, height: 844 } };
const group = { group: true };
const members = { ...group, members: true };
function botAppearance(node) {
  const style = getComputedStyle(node);
  return [style.borderRadius, style.backgroundColor, getComputedStyle(node, "::before").transform];
}
const linked = { connector: true, linked: true };
const png = { name: "chart.png", mimeType: "image/png", buffer: Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=", "base64") };
const file = (name, content) => ({ name, mimeType: "text/plain", buffer: Buffer.from(content) });

async function select(page, name) {
  await button(page, name).click();
  await heading(page, name).waitFor();
  await page.locator("#message-text:enabled").waitFor();
}
async function send(page, value) {
  if (value !== undefined) await message(page).fill(value);
  await sendButton(page).click();
}
async function groupAction(page, action, target) {
  await button(page, "Message actions").click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
  if (target) await page.getByRole("menu", { name: action }).getByRole("menuitem", { name: target, exact: true }).click();
}
async function mentionEveryone(page) {
  await button(page, "Add a Bot mention").click();
  await page.getByRole("option", { name: "@everyone", exact: true }).click();
}
async function attach(page, files) {
  const chooser = page.waitForEvent("filechooser");
  await button(page, "Attach files").click();
  await (await chooser).setFiles(files);
}
async function sheet(page, entry, title = entry) {
  if (entry === "Connected apps") await button(page, "Chat settings").click();
  if (entry === "New Bot" || entry === "New group") {
    await button(page, "Create").click();
    await page.getByRole("menuitem", { name: entry }).click();
  } else await button(page, entry).click();
  const opened = dialog(page, title);
  await opened.waitFor();
  return opened;
}
async function setting(page) {
  await heading(page, "Atlas").waitFor();
  return sheet(page, "Settings", "Atlas settings");
}
const catalogReady = (panel) => panel.locator("[data-app-grid] [data-app]").first().waitFor({ state: "attached" });
const appRow = (panel, slug) => panel.locator('[data-app="' + slug + '"]');
const visibleApps = (panel) => panel.locator("[data-app-grid] [data-app]:not([hidden])");
async function connectedAccounts(panel) {
  const toggle = panel.locator("[data-show-accounts]");
  if (await toggle.isVisible()) await toggle.click();
  await panel.locator("[data-apps-accounts]").waitFor();
  return panel;
}
async function expectValue(locator, expected) {
  await locator.waitFor();
  assert.equal(await locator.inputValue(), expected);
}
async function submitLogin(page, key) {
  await page.getByLabel("Access key").fill(key);
  await button(page, "Continue").click();
}
async function addMemory(sdk, atlas, value = "Keep summaries concise.") {
  return sdk.addMemory(atlas.id, value, { visibility: "private", pinned: false, tags: [] });
}
async function savedTurn(sdk, atlas, prompt) {
  const conversation = await sdk.createConversation(atlas.id);
  const run = await sdk.sendMessage(conversation.id, prompt, randomUUID());
  await sdk.waitForRun(run.id, undefined, AbortSignal.timeout(4500));
  return conversation;
}

scenario("01-valid-sign-in", "Correct access key opens Chat", async (page, { accessKey }) => {
  await submitLogin(page, accessKey);
  await heading(page, "Atlas").waitFor();
}, signIn);
scenario("02-invalid-sign-in", "Incorrect access key shows an error and leaves sign-in usable", async (page, { accessKey }) => {
  await submitLogin(page, "wrong-key");
  await page.locator("#notice").getByText(/access key/i).waitFor();
  await submitLogin(page, accessKey);
  await heading(page, "Atlas").waitFor();
}, signIn);
scenario("03-empty-sign-in", "Blank key is blocked by required-field validation", async (page) => {
  await button(page, "Continue").click();
  assert.equal(await page.getByLabel("Access key").evaluate((element) => element.validity.valueMissing), true);
}, signIn);
scenario("04-sign-out", "Sign out clears the session even after reload", async (page) => {
  await button(page, "Sign out").click();
  await heading(page, "Sign in to chat").waitFor();
  await page.reload();
  await heading(page, "Sign in to chat").waitFor();
});
scenario("05-session-reload", "A signed-in browser can reload the app", async (page) => {
  await heading(page, "Atlas").waitFor();
  await page.reload();
  await heading(page, "Atlas").waitFor();
});
scenario("06-empty-workspace", "An empty workspace offers Bot creation", async (page) => {
  await page.getByRole("heading", { name: "Start a conversation" }).waitFor();
  await page.getByRole("main").getByRole("button", { name: "New Bot" }).click();
  const editor = dialog(page, "New Bot");
  await editor.waitFor();
  await button(editor, "Close").click();
  await page.setViewportSize({ width: 320, height: 550 });
  await button(page, /Meeting notes/).click();
  await expectValue(editor.getByLabel("Name"), "Meeting notes");
  assert.match(await editor.getByLabel("Bot instructions").inputValue(), /open questions/);
}, { empty: true });
scenario("07-create-bot", "Create a Bot and open its conversation", async (page, { sdk }) => {
  const editor = await sheet(page, "New Bot");
  await editor.getByLabel("Name").fill("Research assistant");
  await text(editor, "Customize instructions & tools").click();
  await editor.getByLabel("Bot instructions").fill("Check cited sources.");
  await button(editor, "Create and chat").click();
  await heading(page, "Research assistant").waitFor();
  assert((await sdk.listBots()).some(({ name }) => name === "Research assistant"));
});
scenario("08-cancel-create", "Dismiss Bot creation without saving", async (page, { sdk }) => {
  const editor = await sheet(page, "New Bot");
  await editor.getByLabel("Name").fill("Unsaved");
  const checked = () => editor.locator('[name="tool"]:checked').evaluateAll(nodes => nodes.map(n => n.value));
  const tools = await checked();
  await text(editor, "Customize instructions & tools").click();
  await text(editor, "Start from a template").click();
  await button(editor, /Research partner/).click();
  await expectValue(editor.getByLabel("Name"), "Unsaved");
  assert.deepEqual(await checked(), tools);
  await editor.getByLabel("Bot instructions").fill("Keep this draft");
  await text(editor, "Start from a template").click();
  assert(await button(editor, /Writing coach/).isDisabled());
  await button(editor, "Close").click();
  await editor.waitFor({ state: "hidden" });
  assert.equal((await sdk.listBots()).length, 2);
});
scenario("09-mobile-navigation", "Mobile navigation can select a Bot and close the drawer", async (page) => {
  await button(page, "Open navigation").click();
  await select(page, "Quill");
  assert.equal(await button(page, "Close navigation").isVisible(), false);
}, narrow);
scenario("10-mobile-settings-overflow", "Bot settings stays inside a narrow viewport", async (page) => {
  const box = await setting(page);
  const bounds = await box.boundingBox();
  assert(bounds.x >= 0 && bounds.x + bounds.width <= 390);
  assert.equal(await box.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...narrow, screenshot: true });

scenario("11-post-message", "Send a prompt and see the completed Bot reply", async (page) => {
  await button(page, "Plan a task").click();
  assert.match(await message(page).inputValue(), /Break this goal into steps/);
  assert(await message(page).evaluate(el => el === document.activeElement));
  assert.equal(await button(page, "Compare options").isVisible(), false);
  assert.equal(await page.locator(".line").count(), 0);
  await send(page, "Summarize the plan.");
  await text(page, "Completed: Summarize the plan.").waitFor();
  await expectValue(message(page), "");
});
scenario("12-enter-send", "Enter submits the composer", async (page) => {
  await message(page).fill("Entered from keyboard");
  await message(page).press("Enter");
  await text(page, "Completed: Entered from keyboard").waitFor();
});
scenario("13-shift-enter", "Shift+Enter inserts a line break without dispatching", async (page) => {
  const field = message(page);
  await field.fill("First line");
  await field.press("End");
  await field.press("Shift+Enter");
  await expectValue(field, "First line\n");
  assert.equal(await page.locator("#chat-log article").count(), 0);
});
scenario("14-whitespace-draft", "Whitespace does not enable Send", async (page) => {
  await message(page).fill("  \n  ");
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("15-switch-bot-draft", "Switching Bots preserves each private draft", async (page) => {
  await message(page).fill("Atlas-only draft");
  await select(page, "Quill");
  await expectValue(message(page), "");
  await message(page).fill("Quill-only draft");
  await select(page, "Atlas");
  await expectValue(message(page), "Atlas-only draft");
});
scenario("16-reload-history", "The conversation and reply survive reload", async (page) => {
  await send(page, "Persist this turn");
  await text(page, "Completed: Persist this turn").waitFor();
  await page.reload();
  await text(page, "Completed: Persist this turn").waitFor();
});
scenario("17-new-conversation", "A new conversation starts without the prior timeline", async (page) => {
  await send(page, "Earlier conversation");
  await text(page, "Completed: Earlier conversation").waitFor();
  const hash = new URL(page.url()).hash;
  const transition = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  await page.route(/\/api\/bots\/[^/]+\/conversations$/, async (route) => {
    if (route.request().method() === "POST") {
      transition.resolve();
      await unblock.promise;
    }
    await route.continue();
  });
  await button(page, "New conversation").click();
  try {
    await transition.promise;
    assert(await message(page).isDisabled());
    assert(await button(page, "Attach files").isDisabled());
    assert(await sendButton(page).isDisabled());
  } finally {
    unblock.resolve();
  }
  await text(page, "Send a message to start the conversation.").waitFor();
  assert(await message(page).isEnabled());
  assert.notEqual(new URL(page.url()).hash, hash);
});
scenario("18-conversation-picker", "The history picker can return to a previous conversation", async (page, { sdk, atlas }) => {
  const first = await savedTurn(sdk, atlas, "Review the agenda");
  await savedTurn(sdk, atlas, "Prepare the release");
  await page.reload();
  await page.getByLabel("Private chat history").selectOption(first.id);
  await text(page, "Completed: Review the agenda").waitFor();
  await select(page, "Quill");
  await select(page, "Atlas");
  assert.equal(await page.getByLabel("Private chat history").inputValue(), first.id);
});
scenario("19-quote-message", "A quoted message survives submission and is navigable", async (page) => {
  await send(page, "Quote this original");
  await text(page, "Completed: Quote this original").waitFor();
  await button(page.locator(".line.own [data-message-id]").filter({ has: text(page, "Quote this original") }).first(), "Quote reply").click();
  assert.equal(await button(page, "Atlas").locator(".nav-label").getAttribute("data-preview"), "Draft: Quote reply");
  await send(page, "Follow-up on quote");
  await button(page, "Go to quoted message").click();
  await text(page, "Completed: Follow-up on quote").waitFor();
});
scenario("20-remove-quote", "Removing a quote leaves the draft text intact", async (page) => {
  await send(page, "Original message");
  await text(page, "Completed: Original message").waitFor();
  await button(page.locator(".line.own [data-message-id]").filter({ has: text(page, "Original message") }).first(), "Quote reply").click();
  await message(page).fill("Keep this draft");
  await button(page, "Remove quote").click();
  await expectValue(message(page), "Keep this draft");
});
scenario("21-escape-message", "Markup in a message is rendered as text", async (page) => {
  const value = '<img src=x onerror="window.fixtureExecuted=true">';
  await send(page, value);
  await text(page, `Completed: ${value}`).waitFor();
  assert.equal(await page.evaluate(() => window.fixtureExecuted), undefined);
});

scenario("22-file-only", "A file can be sent without an extra prompt", async (page) => {
  await attach(page, [file("notes.txt", "A note")]);
  await button(page, "Remove reference notes.txt").waitFor();
  await send(page);
  await button(page, "Preview notes.txt").waitFor();
});
scenario("23-image-preview", "An attached PNG is displayed and decodes", async (page) => {
  await attach(page, [png]);
  await button(page, "Remove reference chart.png").waitFor();
  await send(page, "Describe the attachment");
  const image = page.getByRole("img", { name: "chart.png" });
  await image.waitFor();
  assert.equal(await image.evaluate(async (node) => { await node.decode(); return node.naturalWidth; }), 1);
});
scenario("24-preview-text", "A text attachment can be previewed in a dialog", async (page) => {
  await attach(page, [file("brief.txt", "Read this exact brief.")]);
  await button(page, "Remove reference brief.txt").waitFor();
  await send(page);
  await button(page, "Preview brief.txt").click();
  await text(dialog(page, "brief.txt"), "Read this exact brief.").waitFor();
});
scenario("25-download-text", "Downloading an attachment preserves its bytes and filename", async (page) => {
  await attach(page, [file("export.txt", "Export bytes")]);
  await button(page, "Remove reference export.txt").waitFor();
  await send(page);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /export.txt/ }).click();
  const result = await download;
  assert.equal(result.suggestedFilename(), "export.txt");
  assert.equal(await readFile(await result.path(), "utf8"), "Export bytes");
});
scenario("26-remove-attachment", "Remove a selected file before dispatch", async (page) => {
  await attach(page, [file("omit.txt", "Omit this file")]);
  await button(page, "Remove reference omit.txt").click();
  await send(page, "Text only");
  await text(page, "Completed: Text only").waitFor();
  assert.equal(await page.getByRole("link", { name: /omit.txt/ }).count(), 0);
});
scenario("27-multiple-files", "Multiple files render as separate references", async (page) => {
  await attach(page, [file("alpha.txt", "Alpha"), file("beta.txt", "Beta")]);
  await button(page, "Remove reference beta.txt").waitFor();
  await send(page);
  await button(page, "Preview alpha.txt").waitFor();
  await button(page, "Preview beta.txt").waitFor();
});
scenario("28-too-many-files", "The attachment limit reports an actionable error", async (page) => {
  await attach(page, Array.from({ length: 9 }, (_, i) => file(`file-${i}.txt`, "sample")));
  await text(page.locator("#notice"), "You can attach up to 8 files.").waitFor();
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("29-oversized-file", "An oversized attachment is rejected before upload", async (page) => {
  await attach(page, [file("oversized.txt", Buffer.alloc(8 * 1024 * 1024 + 1))]);
  await text(page.locator("#notice"), "oversized.txt exceeds 8 MB.").waitFor();
});
scenario("30-escape-preview", "Escape closes the preview without closing the conversation", async (page) => {
  await attach(page, [file("escape.txt", "Close with Escape")]);
  await button(page, "Remove reference escape.txt").waitFor();
  await send(page);
  await button(page, "Preview escape.txt").click();
  const preview = dialog(page, "escape.txt");
  await preview.waitFor();
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await heading(page, "Atlas").waitFor();
});

scenario("31-answer-choice", "Answer a multiple-choice card and resume the run", async (page) => {
  await send(page, "Ask a choice");
  await button(page.getByRole("region", { name: "Your answer is needed" }), "Markdown").click();
  await text(page, /Tool result: .*Markdown/).waitFor();
});
scenario("32-answer-text", "Submit a free-text answer in the conversation", async (page) => {
  await send(page, "Ask a question");
  await page.getByRole("textbox", { name: "Answer" }).fill("Quarterly report");
  await button(page, "Submit answer").click();
  await text(page, /Tool result: .*Quarterly report/).waitFor();
});
scenario("32b-answer-something-else", "Type a custom answer beside the preset choices", async (page) => {
  await send(page, "Ask a choice");
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await button(card, "Markdown").waitFor();
  assert.deepEqual(await card.locator(".choice-letter").allTextContents(), ["A", "B", "C"]);
  const other = card.getByRole("textbox", { name: "Something else" });
  await other.fill("HTML");
  assert.equal(await other.evaluate((node) => node === document.activeElement), true);
  // Moving to the composer lets queued live redraws rebuild the log; the draft and the preset rows must survive.
  const before = await card.evaluate((node) => node.outerHTML);
  await message(page).click();
  await message(page).fill("Draft while answering");
  await page.waitForTimeout(600);
  assert.equal(await other.inputValue(), "HTML");
  assert.equal(await card.evaluate((node) => node.outerHTML), before);
  await other.click();
  await other.press("Enter");
  await text(page, /Tool result: .*HTML/).waitFor();
});
scenario("32c-answer-something-else-button", "Submit a custom answer with the Something else button", async (page) => {
  await send(page, "Ask a choice");
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await card.getByRole("textbox", { name: "Something else" }).fill("Plain text file");
  await button(card, "Submit answer").click();
  await text(page, /Tool result: .*Plain text file/).waitFor();
  await send(page, "Ask a choice");
  await card.waitFor();
  await message(page).fill("An accessible PDF");
  await message(page).press("Enter");
  await text(page, /Tool result: .*accessible PDF/).waitFor();
  await card.waitFor({ state: "hidden" });
});
scenario("32d-closed-choice", "A closed ask_user choice offers no custom answer", async (page) => {
  await send(page, "Ask a closed choice");
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await button(card, "Text").waitFor();
  assert.equal(await card.getByRole("textbox").count(), 0);
  await button(card, "Markdown").click();
  await text(page, /Tool result: .*Markdown/).waitFor();
});
scenario("33-action-inbox", "Needs attention opens the waiting task", async (page) => {
  await send(page, "Ask a choice");
  await page.getByRole("region", { name: "Your answer is needed" }).waitFor();
  await button(page, /^Needs attention/).click();
  const inbox = dialog(page, "Needs attention");
  await button(inbox, "Open task").click();
  await inbox.waitFor({ state: "hidden" });
  await button(page.getByRole("region", { name: "Your answer is needed" }), "Text").click();
  await text(page, /Tool result: .*Text/).waitFor();
});
scenario("34-approve-file", "A generated report appears after approval", async (page) => {
  await send(page, "Deliver a report");
  await button(page.getByRole("region", { name: "Approval required" }), "Allow once").click();
  await button(page, "Preview report.md").click();
  await text(dialog(page, "report.md"), /Verified/).waitFor();
});
scenario("35-deny-file", "Denying file creation resumes without the artifact", async (page) => {
  await send(page, "Deliver a report");
  await button(page.getByRole("region", { name: "Approval required" }), "Deny").click();
  await text(page, /Tool result: .*declined/i).waitFor();
  assert.equal(await button(page, "Preview report.md").count(), 0);
});
scenario("36-pending-after-reload", "An unanswered action reappears after browser reload", async (page) => {
  await send(page, "Ask a choice");
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await card.waitFor();
  await page.reload();
  await button(card, "Text").click();
  await text(page, /Tool result: .*Text/).waitFor();
});
scenario("37-stop-waiting", "Stop cancels a waiting run and removes its action", async (page) => {
  await send(page, "Ask a choice");
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await card.waitFor();
  await button(page, "Stop task").click();
  await card.waitFor({ state: "detached" });
});

scenario("38-edit-profile", "Renaming a Bot updates the sheet and navigation", async (page) => {
  const settings = await setting(page);
  await settings.getByLabel("Display name").fill("Atlas Editorial");
  await button(settings, "Save profile").click();
  await button(dialog(page, "Atlas Editorial settings"), "Close").click();
  await heading(page, "Atlas Editorial").waitFor();
});
scenario("39-select-model", "A model choice persists on reopening settings", async (page, { sdk, atlas }) => {
  let settings = await setting(page);
  // Read the live nodes in one task. A navigation refresh rebuilds #nav-items, and a
  // locator handle resolved before that refresh is detached by the time its style is
  // read, which yields empty computed styles.
  const [settingsAppearance, sidebarAppearance] = await page.evaluate(() => {
    const appearance = (node) => {
      const style = getComputedStyle(node);
      return [style.borderRadius, style.backgroundColor, getComputedStyle(node, "::before").transform];
    };
    const settingsAvatar = document.querySelector("[data-pick-avatar] .avatar");
    const sidebarAvatar = document.querySelector('#nav-items [data-cmd="select"][data-kind="bot"][aria-label="Atlas"] > .avatar');
    if (!settingsAvatar?.isConnected || !sidebarAvatar?.isConnected) throw new Error("Settings or sidebar Atlas avatar is missing");
    return [appearance(settingsAvatar), appearance(sidebarAvatar)];
  });
  assert.deepEqual(settingsAppearance, sidebarAppearance);
  assert(await settings.getByLabel("Upload avatar").isHidden());
  const chooser = page.waitForEvent("filechooser");
  await button(settings, "Change avatar").press("Enter");
  await (await chooser).setFiles({ ...png, buffer: Buffer.from("invalid") });
  await settings.getByText(/This image could not be read/).waitFor();
  const picture = { ...png, buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwN1/1HwAEGQIobSx3vgAAAABJRU5ErkJggg==", "base64") };
  const upload = settings.getByLabel("Upload avatar");
  await upload.setInputFiles(picture);
  await settings.locator("canvas").waitFor();
  assert(!(await sdk.getBot(atlas.id)).hasAvatar);
  await button(settings, "Undo").click();
  assert.equal(await settings.locator("canvas").count(), 0);
  await upload.setInputFiles(picture);
  await text(settings, png.name).waitFor();
  await settings.getByLabel("Model", { exact: true }).selectOption("fixture-text");
  const change = page.waitForResponse((response) => response.request().method() === "PATCH" && response.url().endsWith(atlas.id));
  await button(settings, "Save profile").click();
  assert((await change).ok());
  assert.equal((await sdk.getBot(atlas.id)).modelId, "fixture-text");
  await button(settings, "Close").click();
  settings = await setting(page);
  await settings.getByRole("option", { name: "fixture-text" }).waitFor({ state: "attached" });
  await expectValue(settings.getByLabel("Model", { exact: true }), "fixture-text");
  assert((await sdk.getBot(atlas.id)).hasAvatar);
  const remove = button(settings, "Remove avatar");
  await remove.click();
  assert.equal(await settings.locator(".avatar img").count(), 0);
  await button(settings, "Undo").click();
  await settings.locator(".avatar img").waitFor();
  await remove.click();
  await button(settings, "Save profile").click();
  await settings.getByText("Save profile to remove").waitFor({ state: "detached" });
  assert(!(await sdk.getBot(atlas.id)).hasAvatar);
});
scenario("40-tool-toggle", "Disabling a Bot tool survives reopening settings", async (page) => {
  let settings = await setting(page);
  await tab(settings, "Tools").click();
  const box = () => settings.getByRole("checkbox", { name: /^Ask for clarification/ });
  const changed = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/tools"));
  const count = settings.locator("[data-enabled-count]");
  const before = parseInt(await count.innerText());
  await box().uncheck();
  assert((await changed).ok());
  await text(settings, new RegExp("^" + (before - 1) + " of [0-9]+ enabled$")).waitFor();
  await button(settings, "Close").click();
  settings = await setting(page);
  await tab(settings, "Tools").click();
  assert.equal(await box().isChecked(), false);
  const search = settings.getByLabel("Find a tool");
  await search.fill("ASK_USER");
  await button(settings, "Enabled").click();
  await text(settings, "No matching tools.").waitFor();
  await button(settings, "Disabled").click();
  await box().waitFor();
  assert.equal(await search.inputValue(), "ASK_USER");
  await page.route("**/api/bots/*/tools", route => route.fulfill({ status: 503, json: { error: "unavailable" } }), { times: 1 });
  await box().press("Space");
  await settings.locator('input[data-tool="ask_user"]:enabled:not(:checked)').waitFor();
  assert.equal(parseInt(await settings.locator("[data-enabled-count]").innerText()), before - 1);
  await box().press("Space");
  await text(settings, "No matching tools.").waitFor();
  await button(settings, "Clear filters").click();
  assert(await box().isChecked());
  assert.equal(await search.inputValue(), "");
  assert.equal(await button(settings, "All").getAttribute("aria-pressed"), "true");
  assert(await search.evaluate(el => document.activeElement === el));
});
scenario("41-create-memory", "Save a pinned private Bot memory", async (page, { sdk, atlas }) => {
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  assert(await settings.getByLabel("New memory").isHidden());
  await text(settings, "+ Add memory").click();
  await page.waitForFunction(() => {
    const save = document.querySelector("#memory-form button");
    const { x, y, width, height } = save.getBoundingClientRect();
    return document.elementFromPoint(x + width / 2, y + height - 1) === save;
  });
  await settings.getByLabel("New memory").fill("Lead with findings.");
  await settings.getByLabel("Pin as a preference").check();
  await button(settings, "Save memory").click();
  await text(settings, "Lead with findings.").waitFor();
  assert.equal((await sdk.listMemories(atlas.id))[0].pinned, true);
});
scenario("42-edit-memory", "Edit memory and normalize comma-separated tags", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  await button(settings, "Edit").click();
  await settings.getByLabel("Edit memory").fill("Keep bullet points concise.");
  await settings.getByLabel(/Tags/).fill("Reports， Writing");
  await button(settings, "Save changes").click();
  await text(settings, "Keep bullet points concise.").waitFor();
  assert.deepEqual((await sdk.listMemories(atlas.id))[0].tags, ["Reports", "Writing"]);
});
scenario("43-memory-history", "Memory revision history can expand and collapse", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  await button(settings, "Revision history").click();
  await text(settings, "Create · Manual").waitFor();
  await button(settings, "Revision history").click();
  await text(settings, "Create · Manual").waitFor({ state: "hidden" });
});
scenario("44-delete-memory", "Delete memory and restore its empty state", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  const settings = await setting(page);
  await tab(settings, "Memory").click();
  await button(settings, "Delete").click();
  const confirm = dialog(page, "Delete memory");
  await button(confirm, "Cancel").click();
  assert.equal((await sdk.listMemories(atlas.id)).length, 1);
  await button(settings, "Delete").click();
  await button(confirm, "Delete").click();
  await text(settings, "No saved memories yet.").waitFor();
});
scenario("45-memory-isolation", "A different Bot's settings do not expose private memory", async (page, { sdk, atlas }) => {
  await addMemory(sdk, atlas);
  await select(page, "Quill");
  const settings = await sheet(page, "Settings", "Quill settings");
  await tab(settings, "Memory").click();
  await text(settings, "No saved memories yet.").waitFor();
});
scenario("46-memory-feature-disabled", "Settings remains usable without the memory plugin", async (page) => {
  const settings = await setting(page);
  await tab(settings, "Tools").click();
  await settings.getByRole("tabpanel", { name: "Tools" }).getByLabel("Find a tool").waitFor();
  assert.equal(await tab(settings, "Memory").count(), 0);
}, { disable: "bot-memory" });

scenario("47-create-group", "Create a group and open its member list", async (page) => {
  const editor = await sheet(page, "New group");
  await editor.getByLabel("Name").fill("Design review");
  await button(editor, "Create group").click();
  await heading(page, "Design review").waitFor();
  await dialog(page, "Group members").waitFor();
});
scenario("48-add-member", "Add an existing Bot to a group", async (page) => {
  await select(page, "Editorial team");
  const panel = await sheet(page, /^Members/, "Group members");
  await panel.getByLabel("Add Bot").selectOption({ label: "Atlas" });
  await button(panel.locator("#add-bot"), "Add").click();
  await button(panel, "Remove Atlas").waitFor();
}, group);
scenario("49-remove-member", "Removing a Bot makes it eligible to add again", async (page) => {
  await select(page, "Editorial team");
  const panel = await sheet(page, /^Members/, "Group members");
  await button(panel, "Remove Atlas").click();
  await panel.getByRole("option", { name: "Atlas" }).waitFor({ state: "attached" });
  assert.equal(await button(panel, "Remove Atlas").count(), 0);
}, members);
scenario("50-mention-bot", "A selected group mention reaches the run dispatch", async (page, { sdk, group, atlas }) => {
  await select(page, "Editorial team");
  const field = message(page);
  assert.equal(await page.locator("#mentions").count(), 0);
  await button(page, "Mention a Bot").click();
  const list = page.getByRole("listbox", { name: "Mention a Bot" });
  await list.waitFor();
  assert(await field.evaluate(node => document.activeElement === node));
  await field.press("Escape");
  await field.fill("");
  await field.pressSequentially("foo@bar.com");
  assert.equal(await field.inputValue(), "foo@bar.com");
  assert.equal(await list.count(), 0);
  for (const key of ["@", "Enter"]) await field.dispatchEvent("keydown", { key, isComposing: true });
  assert.equal(await list.count(), 0);
  await field.press("Space");
  await field.press("@");
  await list.waitFor();
  await field.press("ArrowDown");
  assert.equal(await field.getAttribute("aria-activedescendant"), "mention-1");
  await field.press("ArrowUp");
  assert.equal(await field.getAttribute("aria-activedescendant"), "mention-0");
  await field.press("Escape");
  assert(await field.evaluate(node => document.activeElement === node && node.selectionStart === node.value.length));
  assert.equal(await field.inputValue(), "foo@bar.com @");
  await field.fill("");
  await field.evaluate(node => {
    node.value = "@";
    node.dispatchEvent(new InputEvent("input", { isComposing: true, bubbles: true }));
  });
  assert.equal(await list.count(), 0);
  await field.fill("");
  await field.pressSequentially("@at");
  assert.equal(await list.getByRole("option").count(), 1);
  await list.getByRole("option", { name: "Atlas", exact: true }).locator(".avatar").click();
  await button(page, "Remove mention of Atlas").click();
  assert.equal(await page.locator(".mention-preview").count(), 0);
  await field.pressSequentially("@at");
  await list.waitFor();
  await field.press("Tab");
  await groupAction(page, "Hand off to", "Quill");
  await select(page, "Atlas");
  await select(page, "Editorial team");
  await button(page, "Remove mention of Atlas").waitFor();
  await button(page, "Cancel handoff to Quill").waitFor();
  await field.pressSequentially("@qu");
  await field.press("Tab");
  await button(page, "Remove mention of Atlas").waitFor();
  assert.equal(await button(page, "Cancel handoff to Quill").count(), 0);
  await button(page, "Remove mention of Quill").click();
  assert.equal(await button(page, "Cancel handoff to Quill").count(), 0);
  assert.equal(await field.inputValue(), "");
  await send(page, "Review the draft");
  await text(page, "Completed: Review the draft").waitFor();
  const turn = (await sdk.listGroupMessages(group.id)).find(({ text }) => text === "Review the draft");
  assert(turn);
  const { runs } = await sdk.groupChat(group.id);
  assert(runs.some(({ sourceMessageId, run }) => sourceMessageId === turn.id && run.botId === atlas.id));
}, members);
scenario("50b-group-recipients", "Eight explicit recipients keep the draft and send control visible on phones", async (page, { sdk, group, atlas, quill, release }) => {
  const members = [atlas, quill];
  for (let i = 0; i < 6; i++) {
    const bot = await sdk.createBot(`Reviewer ${i} ${"department".repeat(5)}`, "Review the plan.");
    await sdk.addGroupMember(group.id, "bot", bot.id);
    members.push(bot);
  }
  await select(page, "Editorial team");
  await page.setViewportSize({ width: 320, height: 568 });
  const trigger = button(page, "Add a Bot mention");
  const list = page.getByRole("listbox", { name: "Mention a Bot" });
  const extra = await sdk.createBot("Observer", "Read the plan.");
  await sdk.addGroupMember(group.id, "bot", extra.id);
  const limit = page.getByRole("status").filter({ hasText: "This group has 9 Bots" });
  for (const input of ["@everyone Review", "＠所有人，请确认", "注意，＠全体成员！", "Please @everyone review"]) {
    await message(page).fill(input);
    assert(await sendButton(page).isEnabled());
    assert(await limit.isHidden());
  }
  await mentionEveryone(page);
  await limit.waitFor();
  assert(await sendButton(page).isDisabled());
  await button(page, "Remove @everyone").click();
  await message(page).fill("Discuss `@everyone`");
  await limit.waitFor({ state: "hidden" });
  assert(await sendButton(page).isEnabled());
  const draft = "Stream a report";
  await message(page).fill(draft);
  await limit.waitFor({ state: "hidden" });
  await trigger.click();
  await message(page).press("Escape");
  assert.equal(await message(page).inputValue(), draft);
  for (const [index, bot] of members.entries()) {
    await trigger.click();
    assert.equal(await list.getByRole("option").filter({ has: page.locator(".avatar") }).count(), members.length + 1 - index);
    assert.equal(await list.getByRole("option", { name: "@everyone" }).count(), index === 0 ? 1 : 0);
    await list.getByRole("option", { name: bot.name, exact: true }).click();
    assert.equal(await message(page).inputValue(), draft);
  }
  assert.equal(await page.locator("[data-unmention]").count(), 8);
  assert.equal(await page.locator("#composer select").count(), 0);
  assert(await trigger.isHidden());
  for (const [width, height] of [[320, 568], [740, 320]]) {
    await page.setViewportSize({ width, height });
    const send = await sendButton(page).boundingBox();
    assert(send.y >= 0 && send.y + send.height <= height && send.x + send.width <= width);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize({ width: 320, height: 568 });
  await groupAction(page, "Ask in parallel");
  await button(page, "Cancel parallel replies").waitFor();
  await sendButton(page).click();
  const progress = page.locator(".group-progress").filter({ hasText: "8 parallel tasks" });
  try {
    await progress.waitFor();
    assert(await progress.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  } finally { release.resolve(); }
  await page.locator(".room-activity").waitFor();
  const chat = await sdk.groupChat(group.id);
  const sent = chat.messages.find(m => m.text === draft);
  assert.deepEqual(sent.mentionedBotIds.toSorted(), members.map(bot => bot.id).sort());
  assert.deepEqual(chat.runs.map(({ run }) => run.botId).sort(), sent.mentionedBotIds.toSorted());
  const mention = page.locator(".own .message-text > .mentioned").first();
  assert(await mention.evaluate(n => getComputedStyle(n).color === getComputedStyle(n.parentElement).color));
  await page.setViewportSize({ width: 320, height: 568 });
  const recipients = mention.locator("summary");
  assert.equal(await recipients.innerText(), "@ 8 Bots");
  assert(await recipients.evaluate(n => getComputedStyle(n).color === getComputedStyle(n.closest(".message-text")).color));
  const activity = page.locator(".room-activity > summary");
  await activity.getByText("8 parallel tasks", { exact: false }).waitFor();
  await activity.click();
  assert((await activity.boundingBox()).height < 80);
  await activity.click();
  assert((await mention.locator("..").boundingBox()).height < 120);
  await recipients.focus();
  await recipients.press("Enter");
  assert.deepEqual((await mention.locator(":scope > span").allInnerTexts()).sort(), members.map(bot => "@" + bot.name).sort());
  await recipients.press("Enter");
  assert.equal(await mention.locator(":scope > span:visible").count(), 0);
}, members);

scenario("50c-group-order", "Interleaved replies keep publication order, quotes and the bottom edge", async (page, { sdk, group, atlas, quill, release }) => {
  await select(page, "Editorial team");
  await page.setViewportSize({ width: 320, height: 420 });
  const post = (input, bot) => sdk.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id] }, randomUUID());
  const turns = page.locator("#chat-log .room-turn");
  const order = async () => turns.evaluateAll(nodes => nodes.map(n => n.dataset.roomTurn));
  const gap = async () => page.locator("#chat-log").evaluate(log => log.scrollHeight - log.clientHeight - log.scrollTop);
  const first = await post("Stream a report", atlas);
  await turns.first().getByText("Drafting now").waitFor();
  const second = await post("Check the dates", quill);
  await turns.nth(2).getByText("Completed: Check the dates").waitFor();
  assert(await gap() <= 2);
  release.resolve();
  await turns.nth(3).getByText("Final report").waitFor();
  assert.equal(await turns.nth(3).locator(".earlier-request").innerText(), "Earlier request");
  assert.equal(await turns.nth(2).locator(".earlier-request").count(), 0);
  assert.equal(await page.locator(`#nav-items [data-id="${group.id}"] .nav-label`).getAttribute("data-preview"), "Completed: Check the dates");
  const sidebar = await page.evaluate(async id => (await fetch("/api/sidebar/group/" + id)).json(), group.id);
  assert.equal(sidebar.text, "Completed: Check the dates");
  const ids = (await sdk.groupChat(group.id)).messages.map(m => m.id);
  assert.deepEqual(await order(), ids);
  assert.equal(await turns.nth(3).locator("button.quote").getAttribute("data-id"), first.message.id);
  // A later peer can return to the second question after the first Bot finally replied.
  await page.route("**/api/groups/*/chat*", async route => {
    const response = await route.fetch();
    const json = await response.json();
    const [question, followup, reply, late] = json.messages;
    const peer = { ...reply, id: "another-reply", runId: null, text: "Dates confirmed",
      replyTo: { messageId: followup.id, authorName: followup.authorName, text: followup.text } };
    // Persisted order is authoritative even when timestamps tie or the clock steps back.
    late.at = new Date(Date.parse(question.at) - 1000).toISOString();
    json.messages.push(peer);
    await route.fulfill({ response, json });
  });
  await page.reload();
  await turns.nth(4).waitFor();
  assert.equal(await turns.nth(3).locator(".earlier-request").count(), 1);
  assert.equal(await turns.nth(4).locator(".earlier-request").count(), 0);
  assert.deepEqual(await order(), [...ids, "another-reply"]);
  const quote = turns.nth(4).locator("button.quote");
  assert.equal(await quote.getAttribute("data-id"), second.message.id);
  await quote.click();
  await turns.nth(1).locator(".quote-highlight").waitFor();
}, members);

scenario("50d-delayed-group-events", "A fast POST cannot jump ahead of earlier group events", async (page, { sdk, group, atlas }) => {
  // Delay delivery to Chat while retaining the browser's real subscription.
  await page.addInitScript(() => {
    const queue = [];
    let paused = true;
    window.resumeGroupEvents = () => {
      paused = false;
      for (const deliver of queue.splice(0)) deliver();
    };
    window.EventSource = class extends EventSource {
      set onmessage(handler) {
        super.onmessage = event => {
          const { channel } = JSON.parse(event.data);
          if (paused && channel?.startsWith("/api/groups/")) queue.push(() => handler(event));
          else handler(event);
        };
      }
    };
  });
  await page.reload();
  await select(page, "Editorial team");
  await page.locator('#connection-state[data-status="connected"]').waitFor();
  const prior = await sdk.postGroupMessage(group.id, { input: "Other tab", mentionedBotIds: [atlas.id] }, randomUUID());
  await sdk.waitForRun(prior.runs[0].id, undefined, AbortSignal.timeout(5000));
  await message(page).fill("Current tab");
  await sendButton(page).click();
  const turns = page.locator("#chat-log .room-turn");
  await turns.first().getByText("Current tab", { exact: true }).waitFor();
  assert.equal(await turns.count(), 1);
  await page.evaluate(() => window.resumeGroupEvents());
  const ids = (await sdk.groupChat(group.id)).messages.map(m => m.id);
  const check = async () => {
    await turns.nth(2).getByText("Current tab", { exact: true }).waitFor();
    assert.deepEqual(await turns.evaluateAll(nodes => nodes.map(n => n.dataset.roomTurn)), ids);
  };
  await check();
  await page.reload();
  await check();
}, members);

scenario("50e-group-inflight", "Changing recipients during a slow send keeps the next group draft scoped", async (page, { sdk, group, atlas, quill }) => {
  await select(page, "Editorial team");
  const pick = async name => {
    await button(page, "Add a Bot mention").click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  const wait = Promise.withResolvers();
  const received = Promise.withResolvers();
  await page.route("**/api/groups/*/messages", async route => {
    received.resolve();
    await wait.promise;
    await route.continue();
  }, { times: 1 });
  await pick("Atlas");
  await message(page).fill("First request");
  await sendButton(page).click();
  await received.promise;
  try {
    await button(page, "Remove mention of Atlas").click();
    await pick("Quill");
    await groupAction(page, "Hand off to", "Atlas");
    await message(page).fill("Second request");
  } finally { wait.resolve(); }
  await text(page, "Completed: First request").waitFor();
  await page.locator('#composer:not([aria-busy="true"])').waitFor();
  assert.equal(await message(page).inputValue(), "Second request");
  assert.equal(await button(page, "Remove mention of Quill").count(), 1);
  await button(page, "Cancel handoff to Atlas").waitFor();
  await sendButton(page).click();
  await page.locator(".room-activity").nth(1).waitFor();
  const { messages } = await sdk.groupChat(group.id);
  assert.deepEqual(messages.filter(m => m.authorKind === "user").map(m => m.mentionedBotIds), [[atlas.id], [quill.id]]);
}, members);

scenario("50f-reply-plan", "Only selected recipients affect delivery and their order survives draft restoration", async (page, { sdk, group, atlas, quill }) => {
  await select(page, "Editorial team");
  await page.setViewportSize({ width: 320, height: 568 });
  const field = message(page);
  await field.pressSequentially("@Atlas");
  await field.press("Tab");
  await field.pressSequentially("@Quill Review");
  assert(await sendButton(page).isEnabled());
  assert.equal(await page.locator("[data-unmention]").count(), 1);
  assert.equal((await sdk.groupChat(group.id)).messages.length, 0);
  await button(page, "Add a Bot mention").click();
  await page.getByRole("listbox").getByRole("option", { name: "Quill", exact: true }).click();
  assert.equal(await page.locator("#composer select").count(), 0);
  await groupAction(page, "Move to front", "Quill");
  await button(page, "Open navigation").click();
  await select(page, "Atlas");
  await button(page, "Open navigation").click();
  await select(page, "Editorial team");
  assert.deepEqual(await page.locator("#composer [data-unmention]").evaluateAll(nodes => nodes.map(n => n.dataset.unmention)),
    [quill.id, atlas.id]);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await sendButton(page).click();
  await page.locator(".room-activity > summary").filter({ hasText: "Quill → Atlas" }).waitFor();
  await page.reload();
  await page.locator(".room-activity > summary").filter({ hasText: "Quill → Atlas" }).waitFor();
  const chat = await sdk.groupChat(group.id);
  assert.deepEqual(chat.messages[0].routing.botIds, [quill.id, atlas.id]);
  assert.deepEqual(chat.messages.slice(1).map(m => m.authorId), [quill.id, atlas.id]);
  await field.fill("@Atlas @Quill Second check");
  assert.equal(await page.locator("#composer select").count(), 0);
  for (const name of ["Atlas", "Quill"]) {
    await button(page, "Add a Bot mention").click();
    await page.getByRole("listbox").getByRole("option", { name, exact: true }).click();
  }
  assert.equal(await page.locator("#composer select").count(), 0);
  await groupAction(page, "Ask in parallel");
  await button(page, "Cancel parallel replies").waitFor();
  await sendButton(page).click();
  await page.locator(".room-activity > summary").nth(1).filter({ hasText: /Atlas \+ Quill|Quill \+ Atlas/ }).waitFor();
  await sdk.updateGroupSettings(group.id, { mentionsOnly: true });
  await page.locator("#reply-plan").filter({ hasText: "Mentions only" }).waitFor();
  await send(page, "Thanks");
  await text(page, "No Bot assigned").waitFor();
  assert.equal((await sdk.groupChat(group.id)).runs.length, 4);
  await mentionEveryone(page);
  await button(page, "Remove @everyone").waitFor();
  await groupAction(page, "Ask in order");
  await send(page, "Explicit broadcast");
  await page.locator(".room-activity > summary").nth(2).filter({ hasText: "Atlas → Quill" }).waitFor();
  const after = await sdk.groupChat(group.id);
  assert.equal(after.runs.length, 6);
  assert.deepEqual(after.messages.find(m => m.text === "Explicit broadcast").mentionedBotIds, [atlas.id, quill.id]);
  assert.equal(await button(page, "Remove @everyone").count(), 0);
}, { ...members, routing: true });

scenario("50g-coordinator-receipt", "Coordinator text alone has no confirmed handoff after reload", async (page, { sdk, atlas }) => {
  const team = await sdk.createAutomaticTeam("Owner", atlas.id, randomUUID());
  const { runs: [run] } = await sdk.postGroupMessage(team.id, {
    input: "I have delegated this to the reviewer.", mentionedBotIds: [atlas.id],
  }, randomUUID());
  const result = await sdk.waitForRun(run.id, undefined, AbortSignal.timeout(6000));
  assert.equal(result.childRunId, null);
  await page.reload();
  await select(page, "Owner");
  await text(page, "No confirmed handoff").waitFor();
  assert.equal(await page.locator(".relay-receipt").count(), 0);
}, { routing: true });

scenario("50h-group-addressing", "Only an explicit picker choice broadcasts and replying restores one recipient", async (page, { sdk, group, atlas, quill }) => {
  await select(page, "Editorial team");
  assert.equal(await page.locator("#composer select").count(), 0);
  const field = message(page);
  const broadcast = button(page, "Remove @everyone");
  const option = page.getByRole("option", { name: "@everyone", exact: true });
  const pasted = "Explain @everyone in this document";
  await field.pressSequentially("@everyone");
  await option.waitFor();
  await field.press("Escape");
  assert.equal(await field.inputValue(), "@everyone");
  assert.equal(await broadcast.count(), 0);
  await field.fill("");
  await page.keyboard.insertText(pasted);
  assert.equal(await option.count(), 0);
  await sendButton(page).click();
  await text(page, "Completed: " + pasted).waitFor();
  const first = await sdk.groupChat(group.id);
  assert.equal(first.runs.length, 1);
  assert.deepEqual(first.messages[0].mentionedBotIds, []);

  await groupAction(page, "Allow collaboration");
  await button(page, "Cancel collaboration").click();
  await field.pressSequentially("@everyone");
  await option.waitFor();
  await field.press("Tab");
  await broadcast.waitFor();
  assert.equal(await field.inputValue(), "");
  await select(page, "Atlas");
  assert.equal(await broadcast.count(), 0);
  await select(page, "Editorial team");
  await broadcast.waitFor();
  await send(page, "Check in");
  await page.locator(".room-activity > summary").filter({ hasText: " + " }).waitFor();
  const after = await sdk.groupChat(group.id);
  assert.equal(after.runs.length, 3);
  assert.deepEqual(after.messages.find(m => m.text === "Check in").mentionedBotIds.toSorted(), [atlas.id, quill.id].sort());
  assert.equal(await broadcast.count(), 0);

  await mentionEveryone(page);
  const original = first.messages[1];
  await button(page.locator(`[data-message-id="${original.id}"]`).first(), "Quote reply").click();
  await page.locator("#reply-plan").filter({ hasText: original.authorName }).waitFor();
  assert.equal(await broadcast.count(), 0);
  await send(page, "Please clarify");
  await text(page, "Completed: Please clarify").waitFor();
  const final = await sdk.groupChat(group.id);
  const followup = final.messages.find(m => m.text === "Please clarify");
  assert.deepEqual(final.runs.filter(r => r.sourceMessageId === followup.id).map(r => r.run.botId), [original.authorId]);

  await groupAction(page, "Allow collaboration");
  await select(page, "Atlas");
  await sdk.updateGroupSettings(group.id, { mentionsOnly: true });
  await select(page, "Editorial team");
  assert.equal(await button(page, "Cancel collaboration").count(), 0);
  await page.locator("#reply-plan").filter({ hasText: "Mentions only" }).waitFor();
}, { ...members, routing: true });

scenario("50i-group-without-handoffs", "A room without handoffs keeps attachments and mentions available", async (page, { sdk, group, atlas }) => {
  await select(page, "Editorial team");
  assert.equal(await button(page, "Message actions").count(), 0);
  await button(page, "Attach files").waitFor();
  await message(page).pressSequentially("@Atlas");
  await message(page).press("Tab");
  await button(page, "Remove mention of Atlas").waitFor();
  assert.equal(await button(page, "Message actions").count(), 0);
  await attach(page, [file("note.txt", "Check the note")]);
  await button(page, "Remove reference note.txt").waitFor();
  await send(page, "Review this note");
  await text(page, "Completed: Review this note").waitFor();
  const chat = await sdk.groupChat(group.id);
  assert.deepEqual(chat.messages[0].mentionedBotIds, [atlas.id]);
  assert.equal(chat.messages[0].artifacts[0].name, "note.txt");
  assert.equal(chat.runs.length, 1);
}, { ...members, routing: true, disable: "bot-handoff" });

scenario("51-group-files-empty", "The empty group files panel displays a useful empty state", async (page) => {
  await select(page, "Editorial team");
  const panel = await sheet(page, "Group files");
  await text(panel, /No .* files/i).waitFor();
  const chooser = page.waitForEvent("filechooser");
  await button(panel, "Attach to a message").click();
  await (await chooser).setFiles(file("agenda.txt", "Agenda"));
  await page.locator("#composer-files").getByText(/agenda.txt/).waitFor();
}, group);

scenario("52-connectors-unconfigured", "Connected apps explains how to configure a missing project key", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await text(panel, "HYPERBOT_COMPOSIO_API_KEY").waitFor();
  assert.equal(await panel.locator("input[type=password]").count(), 0);
  assert.equal(await page.evaluate(async () => (await fetch("/api/local/composio-key", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "synthetic-project-key" }) })).ok), false);
});
scenario("53-filter-app", "App catalog filtering selects the matching toolkit", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await catalogReady(panel);
  assert.equal(await panel.locator('select[name="toolkit"]').count(), 0);
  assert.equal(await button(panel, "Get authorization link").count(), 0);
  await panel.getByLabel("Find an app").fill("git");
  await appRow(panel, "github").waitFor();
  assert.deepEqual(await visibleApps(panel).evaluateAll((rows) => rows.map((row) => row.dataset.app)), ["github"]);
}, linked);
scenario("54-filter-no-apps", "No matching apps disables link creation", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await panel.getByLabel("Find an app").fill("no such connector");
  await text(panel, "No matching apps.").waitFor();
  assert.equal(await visibleApps(panel).count(), 0);
  assert.equal(await panel.locator("[data-connect-app]:visible").count(), 0);
}, linked);
scenario("55-composio-link", "A pending authorization updates to a verified connected account", async (page, { applyLink }) => {
  const panel = await sheet(page, "Connected apps");
  await catalogReady(panel);
  await appRow(panel, "gmail").locator("[data-connect-app]").click();
  await panel.getByRole("link", { name: "Open authorization page" }).waitFor();
  await applyLink();
  await button(panel, "Refresh after authorizing").click();
  await text(panel, "Authorization complete. Account connected.").waitFor();
}, { connector: true });
scenario("56-filter-tools", "Search within a connected account's available tools", async (page) => {
  const panel = await connectedAccounts(await sheet(page, "Connected apps"));
  await text(panel, "Grant Bot tool access").click();
  await panel.locator("[data-presets] button").first().waitFor();
  await panel.locator("form[data-grant] summary").click();
  await panel.locator('select[name="tool"]:enabled').waitFor();
  await panel.getByLabel("Find a tool").fill("fetch emails");
  await expectValue(panel.locator('select[name="tool"]'), "GMAIL_FETCH_EMAILS");
  await button(panel, "Close").click();
  await select(page, "Quill");
  const settings = await sheet(page, "Settings", "Quill settings");
  await tab(settings, "Tools").click();
  await button(settings, "Manage apps").click();
  const apps = await connectedAccounts(dialog(page, "Connected apps"));
  await text(apps, "Grant Bot tool access").click();
  assert.equal(await apps.locator('select[name="botId"] option:checked').innerText(), "Quill");
  await page.keyboard.press("Escape");
  await settings.getByLabel("Find a tool").waitFor();
}, linked);
scenario("57-disconnect-app", "Disconnecting the account removes its tools", async (page) => {
  const panel = await connectedAccounts(await sheet(page, "Connected apps"));
  await button(panel, "Disconnect account").click();
  await text(panel, "No connected accounts yet.").waitFor();
}, linked);

scenario("58-create-schedule", "Create a one-time schedule from Chat", async (page, { sdk }) => {
  const panel = await sheet(page, "Automations");
  await text(panel, "New schedule").click();
  const form = panel.locator("#new-schedule");
  await form.getByLabel("Name", { exact: true }).fill("Editorial reminder");
  await form.getByLabel("Run Bot").selectOption({ label: "Atlas" });
  await form.getByLabel("Task instructions").fill("Review the report");
  await form.getByLabel("Start time").fill("2099-10-20T09:00");
  await button(form, "Create schedule").click();
  await text(panel, "Editorial reminder").waitFor();
  assert.equal((await sdk.listSchedules()).length, 1);
}, { screenshot: true });
scenario("59-disabled-schedules", "Webhook controls remain available when schedules are disabled", async (page) => {
  const panel = await sheet(page, "Automations");
  await panel.getByRole("heading", { name: "Webhook" }).waitFor();
  assert.equal(await panel.getByRole("heading", { name: "Schedules" }).count(), 0);
}, { disable: "schedules" });
scenario("60-create-webhook", "Creating a webhook shows a one-time credential", async (page) => {
  const panel = await sheet(page, "Automations");
  await tab(panel, "Webhooks").click();
  await text(panel, "New Webhook").click();
  const form = panel.locator("#new-hook");
  await form.getByLabel("Name", { exact: true }).fill("Editorial webhook");
  await form.getByLabel("Run Bot").selectOption({ label: "Atlas" });
  await form.getByLabel("Task instructions").fill("Review the payload");
  await button(form, "Create Webhook").click();
  const issued = panel.getByLabel(/shown once/);
  await issued.waitFor();
  assert((await issued.inputValue()).length >= 16);
});

scenario("61-file-removal-send-state", "Removing the last attachment disables an empty composer", async (page) => {
  await attach(page, [file("last.txt", "One attachment")]);
  await button(page, "Remove reference last.txt").click();
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("62-file-send-clears-chips", "Submitting an attachment clears the chip and updates Send", async (page) => {
  await attach(page, [file("once.txt", "Attach only once")]);
  await button(page, "Remove reference once.txt").waitFor();
  await send(page);
  await button(page, "Preview once.txt").waitFor();
  await button(page, "Remove reference once.txt").waitFor({ state: "detached" });
  assert.equal(await sendButton(page).isEnabled(), false);
});
scenario("63-no-tool-results", "No tools match, then clearing search restores authorization controls", async (page) => {
  const panel = await connectedAccounts(await sheet(page, "Connected apps"));
  await text(panel, "Grant Bot tool access").click();
  await panel.locator("[data-presets] button").first().waitFor();
  await panel.locator("form[data-grant] summary").click();
  const filter = panel.getByLabel("Find a tool");
  await panel.locator('select[name="tool"]:enabled').waitFor();
  await filter.fill("no such tool");
  await text(panel, "No matching tools.").waitFor();
  assert.equal(await button(panel, "Authorize").isEnabled(), false);
  await filter.fill("");
  assert.equal(await button(panel, "Authorize").isEnabled(), true);
}, linked);
scenario("64-empty-inbox", "Needs attention has a readable empty state", async (page) => {
  const panel = await sheet(page, /^Needs attention/, "Needs attention");
  await text(panel, "Nothing needs your attention.").waitFor();
});
scenario("65-draft-during-send", "A slow send does not erase a newer draft after switching Bots", async (page) => {
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/api/conversations/*/dispatch", async (route) => {
    received.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await send(page, "First message in flight");
  await received.promise;
  try {
    await message(page).fill("Draft typed while sending");
    await select(page, "Quill");
  } finally {
    const response = page.waitForResponse((result) => result.url().endsWith("/dispatch"));
    release.resolve();
    assert((await response).ok());
  }
  await select(page, "Atlas");
  await text(page, "Completed: First message in flight").waitFor();
  await expectValue(message(page), "Draft typed while sending");
});

scenario("66-mobile-connector", "App search and its empty-state guidance fit a narrow viewport", async (page) => {
  await button(page, "Open navigation").click();
  const panel = await sheet(page, "Connected apps");
  const filter = panel.getByLabel("Find an app");
  await catalogReady(panel);
  assert.equal(await panel.locator(".apps-grid").evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length), 1);
  const rows = await visibleApps(panel).evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().x)));
  assert(rows.every((x) => x === rows[0]));
  await filter.fill("unknown connector");
  await text(panel, "No matching apps.").waitFor();
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...linked, ...narrow });

scenario("67-accounts-before-catalog", "Slow app catalog never blocks connected accounts", async (page, { accessKey }) => {
  const release = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  await page.route("**/api/connectors", async (route) => {
    calls++;
    entered.resolve();
    await release.promise;
    await route.continue();
  });
  await submitLogin(page, accessKey);
  await page.getByLabel("Chat settings").waitFor();
  assert.equal(calls, 0);
  let panel;
  try {
    panel = await sheet(page, "Connected apps");
    await entered.promise;
    await text(panel, "Loading the app catalog…").waitFor();
    await connectedAccounts(panel);
    await button(panel, "Disconnect account").waitFor();
    await button(panel, "Back to apps").click();
    await panel.getByLabel("Find an app").fill("git");
  } finally { release.resolve(); }
  await catalogReady(panel);
  assert.deepEqual(await visibleApps(panel).evaluateAll((rows) => rows.map((row) => row.dataset.app)), ["github"]);
  await button(panel, "Close").click();
  panel = await sheet(page, "Connected apps");
  await catalogReady(panel);
  assert.equal(calls, 1);
}, { ...linked, ...signIn });

scenario("68-tools-on-demand", "An account only fetches available tools after opening tool access", async (page) => {
  let requests = 0;
  await page.route("**/api/connections/*/tools", (route) => {
    requests++;
    return route.continue();
  });
  const panel = await sheet(page, "Connected apps");
  await catalogReady(panel);
  await connectedAccounts(panel);
  await button(panel, "Disconnect account").waitFor();
  assert.equal(requests, 0);
  await text(panel, "Grant Bot tool access").click();
  await panel.locator("[data-presets] button").first().waitFor();
  await panel.locator("form[data-grant] summary").click();
  await panel.locator('select[name="tool"]:enabled').waitFor();
  assert.equal(requests, 1);
}, linked);

scenario("69-catalog-failure-isolated", "A catalog error leaves existing accounts usable and offers retry", async (page, { accessKey }) => {
  const release = Promise.withResolvers();
  await page.route("**/api/connectors", async (route) => {
    await release.promise;
    await route.fulfill({ status: 502, json: { error: "connector_catalog_unavailable" } });
  }, { times: 1 });
  await submitLogin(page, accessKey);
  let panel;
  try {
    panel = await sheet(page, "Connected apps");
    await connectedAccounts(panel);
    await button(panel, "Disconnect account").waitFor();
    await button(panel, "Back to apps").click();
  } finally { release.resolve(); }
  await button(panel, "Retry loading apps").click();
  await catalogReady(panel);
}, { ...linked, ...signIn });

scenario("70-catalog-background-refresh", "Cached apps stay searchable until a fresh catalog updates the open sheet", async (page, { accessKey }) => {
  const release = Promise.withResolvers();
  await page.route("**/api/connectors?fresh=1", async (route) => {
    await release.promise;
    await route.fulfill({ json: [
      { slug: "github", name: "GitHub", tools: [], triggers: [] },
      { slug: "gmail", name: "Gmail", tools: [], triggers: [] },
      { slug: "slack", name: "Slack", tools: [], triggers: [] },
    ] });
  });
  await submitLogin(page, accessKey);
  const panel = await sheet(page, "Connected apps");
  const filter = panel.getByLabel("Find an app");
  const shown = () => visibleApps(panel).evaluateAll((rows) => rows.map((row) => row.dataset.app));
  try {
    await catalogReady(panel);
    await filter.fill("git");
    assert.deepEqual(await shown(), ["github"]);
  } finally { release.resolve(); }
  await appRow(panel, "slack").waitFor({ state: "attached" });
  await expectValue(filter, "git");
  assert.deepEqual(await shown(), ["github"]);
  await filter.fill("slack");
  assert.deepEqual(await shown(), ["slack"]);
}, { ...linked, ...signIn });
scenario("71-navigation-search", "Navigation search filters Bots and groups and Enter opens one match", async (page) => {
  await button(page, "Search conversations").click();
  const search = page.getByRole("searchbox", { name: "Find a Bot or group" });
  await search.press("Escape");
  await send(page, "archipelago 星光笔记");
  await text(page, "archipelago 星光笔记").first().waitFor();
  await page.keyboard.press("Control+k");
  await search.fill("editorial");
  await button(page, "Atlas").waitFor({ state: "hidden" });
  await search.press("Enter");
  await heading(page, "Editorial team").waitFor();
  await search.fill("星光");
  await page.locator("#message-matches button").first().waitFor();
  await search.press("Enter");
  await heading(page, "Atlas").waitFor();
  await text(page, "archipelago 星光笔记").first().waitFor();
  await search.fill("");
  await button(page, "Atlas").waitFor();
}, group);
scenario("72-navigation-empty", "Navigation search provides an empty state and can be cleared", async (page) => {
  await button(page, "Search conversations").click();
  const search = page.getByRole("searchbox", { name: "Find a Bot or group" });
  await search.fill("no match");
  await text(page, "No matching Bots or groups.").waitFor();
  await search.fill("");
  await button(page, "Quill").waitFor();
  await text(page, "No matching Bots or groups.").waitFor({ state: "hidden" });
});
scenario("73-mobile-drawer-focus", "The mobile drawer closes on Escape and restores keyboard focus", async (page) => {
  const toggle = button(page, "Open navigation");
  await toggle.click();
  await button(page, "Close menu").waitFor();
  assert.equal(await page.locator("#workspace").evaluate((node) => node.inert), true);
  await page.keyboard.press("Escape");
  await button(page, "Close menu").waitFor({ state: "hidden" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await toggle.evaluate((node) => document.activeElement === node), true);
}, narrow);
scenario("74-mobile-long-title", "Long titles and history controls fit a 320px chat", async (page, { sdk, atlas }) => {
  const title = "Editorial research and publishing assistant";
  await sdk.updateBot(atlas.id, { name: title });
  await savedTurn(sdk, atlas, "First conversation");
  await savedTurn(sdk, atlas, "Second conversation");
  await page.reload();
  await heading(page, title).waitFor();
  const history = page.getByLabel("Private chat history");
  await history.waitFor();
  assert(!((await history.textContent()).includes("Private chat ·")));
  const pickerBox = await history.boundingBox();
  const newChatBox = await button(page, "New conversation").boundingBox();
  assert(newChatBox.y >= pickerBox.y + pickerBox.height);
  assert.equal(await page.locator(".workspace-heading").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
  await page.locator("#message-text:enabled").waitFor();
  const composer = await page.locator("#composer").boundingBox();
  assert(composer.x >= 0 && composer.x + composer.width <= 320);
  assert(composer.height < 70);
  await message(page).fill("First line\nSecond line\n第三行");
  assert((await page.locator("#composer").boundingBox()).height > composer.height);
  assert(await page.locator("#composer").evaluate(node => node.scrollWidth <= node.clientWidth));
}, { viewport: { width: 320, height: 780 }, screenshot: true });
scenario("75-visual-desktop", "Desktop conversation keeps message and composer columns aligned", async (page) => {
  await send(page, "Review the editorial plan and list the decisions for the next meeting.");
  await text(page, "Completed: Review the editorial plan and list the decisions for the next meeting.").waitFor();
  await send(page, "Ask a choice");
  await page.getByRole("region", { name: "Your answer is needed" }).waitFor();
  // SSE can replace the log between two Playwright calls. Measure the same rendered layout.
  const layout = await page.waitForFunction(() => {
    const log = document.querySelector(".log-inner")?.getBoundingClientRect();
    const composer = document.querySelector("#composer")?.getBoundingClientRect();
    if (log?.width && composer?.width) return [log.x - composer.x, log.width - composer.width];
  });
  const [offset, widthDifference] = await layout.jsonValue();
  assert(Math.abs(offset) <= 2 && Math.abs(widthDifference) <= 2);
}, { viewport: { width: 1320, height: 900 }, screenshot: true });
scenario("76-visual-connected-apps", "Connected apps shows accounts and a readable catalog without clipping", async (page) => {
  const panel = await sheet(page, "Connected apps");
  await catalogReady(panel);
  assert.equal(await panel.locator(".apps-grid").evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length), 2);
  assert(await panel.evaluate((node) => node.getBoundingClientRect().width > 700));
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
  await connectedAccounts(panel);
  await button(panel, "Disconnect account").waitFor();
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...linked, screenshot: true });

scenario("77-settings-tabs", "Settings keeps an edited draft while switching tabs with the keyboard", async (page) => {
  const settings = await setting(page);
  const name = settings.getByLabel("Display name");
  await name.fill("Draft display name");
  const tabTop = () => tab(settings, "Profile").evaluate(node => node.getBoundingClientRect().top);
  const top = await tabTop();
  await tab(settings, "Profile").focus();
  await page.keyboard.press("ArrowRight");
  await settings.getByLabel("Find a tool").waitFor();
  assert.equal(await tabTop(), top);
  assert.equal(await tab(settings, "Tools").getAttribute("aria-selected"), "true");
  assert.equal(await tab(settings, "Tools").evaluate((node) => node === document.activeElement), true);
  await settings.getByLabel("Find a tool").fill("ask");
  await button(settings, "Manage apps").click();
  const apps = dialog(page, "Connected apps");
  await text(apps, "HYPERBOT_COMPOSIO_API_KEY").waitFor();
  await button(apps, "Close").click();
  await expectValue(settings.getByLabel("Find a tool"), "ask");
  await tab(settings, "Profile").click();
  await expectValue(name, "Draft display name");
}, { ...narrow, screenshot: true });

scenario("78-tool-search", "Bot settings shows a clear no-results state and filters tools", async (page) => {
  const settings = await setting(page);
  await tab(settings, "Tools").click();
  const search = settings.getByLabel("Find a tool");
  assert.equal(await search.getAttribute("placeholder"), "Search tools…");
  assert(await settings.locator("#bot-tools-panel li").evaluateAll(rows => rows.length > 0 && rows.every(row => {
    const hint = row.querySelector("small");
    return !row.querySelector("strong").textContent.includes("_") && hint.textContent.length < 50
      && getComputedStyle(hint).whiteSpace === "nowrap"
      && row.querySelector("input").getBoundingClientRect().left >= hint.getBoundingClientRect().right;
  })));
  await search.fill("no such tool");
  await text(settings, "No matching tools.").waitFor();
  await search.fill("ask for clarification");
  await settings.getByRole("checkbox", { name: /Ask for clarification/ }).waitFor();
  await search.fill("clarification ask");
  await settings.getByRole("checkbox", { name: /Ask for clarification/ }).waitFor();
  assert.equal(await settings.getByRole("checkbox", { name: /Get UTC time/ }).count(), 0);
}, { ...narrow, screenshot: true });

scenario("79-automation-tabs", "A schedule draft survives switching to Webhooks and back", async (page) => {
  await button(page, "Open navigation").click();
  const panel = await sheet(page, "Automations");
  await text(panel, "New schedule").click();
  const field = panel.locator("#new-schedule").getByLabel("Name", { exact: true });
  await field.fill("Pending editorial reminder");
  await tab(panel, "Webhooks").click();
  await text(panel, "New Webhook").waitFor();
  await tab(panel, "Schedules").click();
  await expectValue(field, "Pending editorial reminder");
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { viewport: { width: 320, height: 780 }, screenshot: true });

scenario("80-members-layout", "The roster and add-member controls stay readable at 320px", async (page) => {
  await button(page, "Open navigation").click();
  await select(page, "Editorial team");
  const panel = await sheet(page, /^Members/, "Group members");
  await panel.getByRole("heading", { name: "Add members" }).waitFor();
  await button(panel, "Remove Atlas").waitFor();
  assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { ...members, viewport: { width: 320, height: 780 }, screenshot: true });
scenario("81-standalone-task-panel", "A standalone task separates the request, approval and result", async (page, { sdk, atlas }) => {
  await sdk.createRun(atlas.id, "Ask a choice", randomUUID());
  await button(page, /Needs attention.*1/).click();
  const inbox = dialog(page, "Needs attention");
  await button(inbox, "Open task").click();
  const detail = dialog(page, "Atlas");
  await detail.getByRole("heading", { name: "Request" }).waitFor();
  await button(detail, "Markdown").click();
  await detail.getByRole("heading", { name: "Result" }).waitFor();
  await text(detail, /Tool result: .*Markdown/).waitFor();
  assert.equal(await detail.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
}, { screenshot: true });

scenario("82-history-anchor", "Paging and streaming preserve the visible message across delayed images", async (page, state) => {
  const { group, sdk, atlas, release } = state;
  const image = rgbPng(240, 180, Buffer.alloc(240 * 180 * 3, 125));
  const code = "中  a  文";
  const article = ["# Report", "| Name | Description |", "| --- | --- |", "| X | " + "wide".repeat(90) + " |",
    "", "```", code, "```", ...Array(9).fill("Paragraph\n")].join("\n");
  const name = "image".repeat(24) + "-sample.png";
  let images = 0;
  await page.route("**/api/artifacts/*/image", async route => {
    await new Promise(resolve => setTimeout(resolve, 200 + (images++ % 7) * 100));
    await route.fulfill({ contentType: "image/png", body: image });
  });
  await page.route("**/api/groups/*/chat*", async route => {
    const end = Number(new URL(route.request().url()).searchParams.get("before") ?? 360);
    const messages = Array.from({ length: 60 }, (_, i) => {
      const n = end - 60 + i;
      return { id: "history-" + n, authorKind: "bot", authorName: atlas.name, authorId: atlas.id, mentionedBotIds: [],
        at: new Date(1700000000000 + n).toISOString(), text: i === 36 ? article : "History " + n,
        artifacts: i >= 54 && end >= 240 && end < 360 ?
          [{ id: "chart-" + n, name, mediaType: "image/png" }] : [] };
    });
    await route.fulfill({ json: { messages, runs: [], eventCursor: 0, before: end > 60 ? String(end - 60) : null } });
  });
  await select(page, "Editorial team");
  await page.locator("#chat-log").evaluate(node => { node.style.overflowAnchor = "none"; });
  const footer = page.locator(".composer-wrap");
  const bottom = (await footer.boundingBox()).y;
  const log = page.locator("#chat-log");
  const y = locator => locator.evaluate(node => node.getBoundingClientRect().y);
  for (let i = 0; i < 5; i++) {
    const selector = '[data-message-id="history-' + (300 - 60 * i) + '"]';
    const anchor = log.locator(selector);
    await anchor.waitFor();
    const view = await log.evaluate(async (node, { selector, bottom, disturb }) => {
      await document.fonts.ready;
      node.scrollTop = 0;
      // Reproduce a late initial scroll after the first layout sample.
      if (disturb) requestAnimationFrame(() => requestAnimationFrame(() => { node.scrollTop = node.scrollHeight; }));
      const deadline = performance.now() + 3000;
      let stable = 0;
      let sample;
      do {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const bounds = node.getBoundingClientRect();
        const y = node.querySelector(selector)?.getBoundingClientRect().y ?? null;
        const { scrollTop } = node;
        const top = bounds.top;
        const end = Math.min(bounds.bottom, bottom);
        const visible = scrollTop === 0 && y !== null && y >= top && y < end;
        const unchanged = sample?.y === y && sample.top === top && sample.end === end;
        stable = visible ? (unchanged ? stable + 1 : 1) : 0;
        sample = { scrollTop, top, end, y, stable };
        if (stable >= 3) break;
        if (scrollTop !== 0) node.scrollTop = 0;
      } while (performance.now() < deadline);
      return sample;
    }, { selector, bottom, disturb: i === 0 });
    const before = view.y;
    assert(view.stable >= 3 && view.scrollTop === 0 && before >= view.top && before < bottom,
      `expected the first message in view before prepend ${i}: ${JSON.stringify(view)}`);
    await button(page, "Load earlier messages").click();
    await log.locator('[data-message-id="history-' + (240 - 60 * i) + '"]').waitFor();
    if (i < 2) await log.locator(".artifact-image img").evaluateAll(nodes =>
      Promise.all(nodes.map(img => { img.loading = "eager"; return img.decode(); })));
    const after = await y(anchor);
    assert(Math.abs(after - before) <= 4, `anchor drift after prepend ${i} from ${before} to ${after}`);
    assert.equal(await y(footer), bottom);
  }
  assert(images >= 12);
  const download = log.getByRole("link", { name, exact: true }).first();
  assert.equal(await download.textContent(), name);
  assert(await download.locator("span").evaluate(node => node.scrollWidth > node.clientWidth));
  assert.equal(await log.locator("[data-message-id]").count(), 360);
  const currentY = () => log.evaluate(node => node.querySelector('[data-message-id="history-60"]').getBoundingClientRect().y);
  const top = await currentY();
  await sdk.postGroupMessage(group.id, { input: "Stream a report", mentionedBotIds: [atlas.id] }, randomUUID());
  await text(page, "Drafting now").waitFor();
  assert(Math.abs(await currentY() - top) <= 4, `scroll moved from ${top} to ${await currentY()}`);
  release.resolve();
  await text(page, "Final report").waitFor();
  assert(Math.abs(await currentY() - top) <= 4, `scroll moved from ${top} to ${await currentY()}`);
  const pre = log.locator("pre code").first();
  assert.equal((await pre.textContent()).trim(), code);
  assert.equal(await pre.evaluate(node => getComputedStyle(node).textAutospace), "no-autospace");
  await log.evaluate(node => { node.scrollTop = node.scrollHeight; });
  assert(await y(text(page, "Final report")) < bottom);
}, { ...members, timeout: 45_000 });

scenario("83-answer-refresh", "A waiting answer keeps its draft and replays background changes on blur", async (page, { sdk, group, atlas, quill }) => {
  await select(page, "Editorial team");
  const post = (bot, input) => sdk.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id] }, randomUUID());
  await post(atlas, "Ask a question");
  const answer = page.getByRole("textbox", { name: "Answer" });
  await answer.fill("Still editing");
  const { runs: [run] } = await post(quill, "Background request");
  await sdk.waitForRun(run.id, undefined, AbortSignal.timeout(3000));
  await page.waitForTimeout(300);
  assert(await answer.evaluate(node => document.activeElement === node));
  await answer.blur();
  await text(page, "Completed: Background request").waitFor();
  assert.equal(await answer.inputValue(), "Still editing");
  const firstDetails = page.locator(".run-card").filter({ has: answer }).getByLabel("Task details");
  await firstDetails.focus();
  const { runs: [second] } = await post(quill, "Stream a report");
  const task = page.locator(`[data-run-id="${second.id}"]`);
  await text(task, "Drafting now").waitFor();
  await firstDetails.and(page.locator(":focus")).waitFor();
  // Streaming can replace the entire card between resolving a locator and measuring it.
  await page.waitForFunction(id => {
    const node = document.querySelector(`[data-run-id="${CSS.escape(id)}"]`);
    const icon = node?.querySelector(":scope > .avatar.bot")?.getBoundingClientRect();
    const header = node?.querySelector(".run-header")?.getBoundingClientRect();
    return icon?.width && header && icon.right <= header.left && Math.abs(icon.top - header.top) < 2;
  }, second.id);
  assert.equal(await button(page, "Stop task").isVisible(), false);
  await task.getByLabel("Task details").click();
  await button(task, "Stop this task").click();
  await button(page, "Stop task").waitFor();
  assert.equal((await sdk.getRun(second.id)).state, "cancelled");
  assert.equal(await answer.inputValue(), "Still editing");
}, members);

scenario("84-upload-width", "The busy upload label retains its space", async page => {
  const ready = Promise.withResolvers();
  await page.route("**/api/artifacts/uploads*", async route => { await ready.promise; await route.continue(); });
  const buttonBox = () => page.locator("#attach-files").boundingBox();
  const idle = await buttonBox();
  const sendX = (await sendButton(page).boundingBox()).x;
  try {
    await attach(page, [png]);
    await button(page, "Uploading…").waitFor();
    assert.equal((await buttonBox()).width, idle.width);
    assert.equal((await sendButton(page).boundingBox()).x, sendX);
  } finally { ready.resolve(); }
  await button(page, "Remove reference chart.png").waitFor();
  assert.equal(await button(page, "Attach files").textContent(), "+");
  assert.equal((await buttonBox()).width, idle.width);
});

scenario("85-background-reply", "A switched-away reply becomes unread and clears on return", async (page, { release }) => {
  const atlas = button(page, "Atlas");
  await send(page, "Stream a report");
  await text(page, "Drafting now").waitFor();
  await select(page, "Quill");
  assert.equal(await atlas.getAttribute("data-activity"), "working");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  release.resolve();
  await page.locator('[data-activity="unread"]').waitFor();
  assert.equal(await atlas.getAttribute("aria-description"), "Unread reply");
  assert.equal(await page.title(), "(1) Hyperbot");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  assert.equal(await page.title(), "Hyperbot");
  await select(page, "Atlas");
  await text(page, "Final report").waitFor();
  assert.equal(await atlas.getAttribute("data-activity"), null);
});

scenario("86-pending-rows", "Group decisions stay on their own row in the mobile drawer", async (page, { sdk, group, atlas }) => {
  await send(page, "Ask a question");
  await page.getByRole("textbox", { name: "Answer" }).waitFor();
  await page.locator(".mobile-nav").click();
  const room = button(page, "Editorial team");
  await page.locator('[data-kind="bot"][data-activity="pending"]').waitFor();
  assert.equal(await room.getAttribute("data-activity"), null);
  await sdk.postGroupMessage(group.id, { input: "Ask a choice", mentionedBotIds: [atlas.id] }, randomUUID());
  await page.locator('[data-kind="group"][data-activity="pending"]').waitFor();
  assert.equal(await room.getAttribute("aria-description"), "Needs attention");
  assert.equal(await button(page, "Atlas").getAttribute("data-activity"), "pending");
  assert.equal(await page.locator('[data-cmd="inbox"] .badge').textContent(), "2");
  assert(await room.evaluate(node => node.scrollWidth <= node.clientWidth));
}, { ...members, viewport: { width: 320, height: 780 } });

scenario("87-background-failure", "Failed tasks remain marked until their row is viewed", async (page, { release }) => {
  await send(page, "Fail in background");
  await page.locator('[data-activity="working"]').waitFor();
  await select(page, "Quill");
  release.resolve();
  await page.locator('[data-activity="failed"]').waitFor();
  const atlas = button(page, "Atlas");
  assert.equal(await atlas.getAttribute("aria-description"), "Failed or interrupted");
  await select(page, "Atlas");
  assert.equal(await atlas.getAttribute("data-activity"), null);
});

scenario("88-project-key", "Local setup verifies the project key and opens apps immediately", async page => {
  await button(page, "Open navigation").click();
  const panel = await sheet(page, "Connected apps");
  const input = panel.getByLabel("Project API key");
  assert.equal(await input.getAttribute("type"), "password");
  await input.fill("synthetic-invalid");
  await button(panel, "Verify and save").click();
  await text(panel, /Composio rejected/).waitFor();
  assert.equal(await input.inputValue(), "");
  await page.route("**/api/connectors*", route => route.fulfill({ json: [{ slug: "github", name: "GitHub" }] }));
  await page.route("**/api/connections", route => route.fulfill({ json: [] }));
  await input.fill("synthetic-key-for-this-test");
  await button(panel, "Verify and save").click();
  await appRow(panel, "github").waitFor();
  assert(!await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("synthetic-key-for-this-test")));
  await button(panel, "Close").click();
  await sheet(page, "Connected apps");
  await appRow(panel, "github").waitFor();
}, { ...narrow, saveProjectKey: async key => key === "synthetic-invalid" ? "rejected" : assert.equal(key, "synthetic-key-for-this-test") });

scenario("89-handoff-error", "A receiver failure is reported once and both file panels stay accessible", async (page, { sdk, group, atlas, quill }) => {
  const { runs: [parent] } = await sdk.postGroupMessage(group.id, {
    input: "Review this and hand it off", mentionedBotIds: [atlas.id], handoffBotId: quill.id,
  }, randomUUID());
  const done = await sdk.waitForRun(parent.id, undefined, AbortSignal.timeout(6000));
  assert.equal(done.state, "failed");
  assert.ok(done.childRunId);
  await select(page, "Editorial team");
  const source = page.locator(`[data-run-id="${parent.id}"]`);
  const target = page.locator(`[data-run-id="${done.childRunId}"]`);
  await text(source, "Handed off").waitFor();
  await text(source, /To Quill/).waitFor();
  await target.locator('[data-state="failed"]').waitFor();
  assert.equal(await source.locator('[data-state="failed"]').count(), 0);
  assert.equal(await source.locator("p.muted").count(), 0);
  assert.equal(await target.locator("p.muted").count(), 1);
  for (const card of [source, target]) {
    assert.equal(await button(card, "Files").isVisible(), false);
    await card.getByLabel("Task details").click();
    await button(card, "Files").waitFor();
  }
}, { group: true, members: true, failReceiver: true, screenshot: true });
scenario("90-chat-settings", "Appearance and the send shortcut persist without disturbing a draft", async page => {
  await page.emulateMedia({ colorScheme: "light" });
  await message(page).fill("Keep this draft");
  const panel = await sheet(page, "Chat settings", "Chat settings");
  const sections = panel.getByRole("navigation", { name: "Settings sections" });
  const positions = () => sections.locator("button").evaluateAll(items => items.map(button => {
    const icon = button.querySelector("svg");
    const label = button.querySelector("span:nth-child(2)");
    return [icon?.getBoundingClientRect().left, label?.getBoundingClientRect().left, button.clientHeight];
  }));
  const before = await positions();
  assert(before.length >= 2 && before[0][0] > 0 && before[0][1] > before[0][0]);
  assert(before.every(row => row.every((value, i) => value === before[0][i])));
  await button(sections, "Workspace").click();
  assert.deepEqual(await positions(), before);
  await button(sections, "General").click();
  const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  await panel.getByText("Dark", { exact: true }).click();
  assert.equal(await scheme(), "dark");
  await panel.getByText("System", { exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.appearance === "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.dataset.appearance === "dark");
  await panel.getByLabel("Send messages with").selectOption("modifier");
  await page.keyboard.press("Escape");
  await expectValue(message(page), "Keep this draft");
  await page.reload();
  await page.locator("#message-text:enabled").waitFor();
  assert.equal(await scheme(), "dark");
  await message(page).fill("First");
  await message(page).press("Enter");
  await expectValue(message(page), "First\n");
  await message(page).pressSequentially("Second");
  await message(page).press("Control+Enter");
  await text(page, "Completed: First Second").waitFor();
});
scenario("91-mobile-settings", "Mobile preferences fit the drawer and open app settings", async page => {
  await button(page, "Open navigation").click();
  const panel = await sheet(page, "Chat settings", "Chat settings");
  assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth));
  const icons = panel.locator("nav svg");
  assert.equal(await icons.count(), 4);
  const centers = () => icons.evaluateAll(list => list.map(icon => icon.getBoundingClientRect().left));
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const initial = await centers();
    await button(panel, "Workspace").click();
    assert.deepEqual(await centers(), initial);
    assert(await panel.locator("nav").evaluate(nav => nav.scrollWidth <= nav.clientWidth));
    await button(panel, "General").click();
    assert.deepEqual(await centers(), initial);
  }
  await button(panel, "Connected apps").click();
  await catalogReady(dialog(page, "Connected apps"));
}, { ...narrow, ...linked });

scenario("98-archive-private", "Deletion confirms the selected target and preserves other drafts", async (page, { sdk, atlas }) => {
  const action = name => page.getByRole("menuitem", { name, exact: true });
  const choose = async (target, item, confirm) => {
    await button(page, target).click({ button: "right" });
    await action(item).click();
    const prompt = page.locator("#confirm-dialog");
    await prompt.waitFor();
    assert((await prompt.innerText()).includes(target));
    await prompt.locator(confirm ? "[data-confirm]" : "[data-cancel]").click();
    await prompt.waitFor({ state: "hidden" });
  };
  await message(page).fill("Keep this draft");
  await select(page, "Quill");
  await message(page).fill("Discard this draft");
  await select(page, "Atlas");
  const old = (await sdk.listConversations(atlas.id))[0].id;
  await choose("Atlas", "Delete conversation", false);
  assert.equal(await message(page).inputValue(), "Keep this draft");
  await choose("Quill", "Delete Bot", true);
  await button(page, "Quill").waitFor({ state: "detached" });
  assert.equal(await message(page).inputValue(), "Keep this draft");
  await choose("Atlas", "Delete conversation", true);
  await page.waitForURL(url => !url.hash.includes(old));
  await page.locator("#message-text:enabled").waitFor();
  assert.equal(await message(page).inputValue(), "");
  await assert.rejects(sdk.conversationChat(old), { status: 404 });
  await choose("Atlas", "Delete Bot", true);
  await text(page, "Start a conversation").waitFor();
  assert.deepEqual(await sdk.listBots(), []);
});

scenario("99-archive-unavailable", "Older hosts never offer private deletion or group disband", async page => {
  for (const name of ["Atlas", "Editorial team"]) {
    await button(page, name).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New window" }).waitFor();
    assert.equal(await page.getByRole("menuitem", { name: /Delete|Disband/ }).count(), 0);
    await page.keyboard.press("Escape");
  }
}, { ...group, legacyArchive: true });

scenario("100-delete-bot-and-disband-group", "Settings can delete a grouped Bot and Members can disband a group while keeping member Bots", async (page, { sdk }) => {
  // Delete Quill from Bot Settings even though Quill is a member of Editorial team
  await select(page, "Quill");
  await button(page, "Settings").click();
  const settingsDialog = dialog(page, "Quill settings");
  await settingsDialog.waitFor();
  const clickConfirm = async (scope, label, accept) => {
    await button(scope, label).click();
    const prompt = page.locator("#confirm-dialog");
    await prompt.waitFor();
    await prompt.locator(accept ? "[data-confirm]" : "[data-cancel]").click();
    await prompt.waitFor({ state: "hidden" });
  };
  await clickConfirm(settingsDialog, "Delete Bot", false);
  assert(await settingsDialog.isVisible());
  await clickConfirm(settingsDialog, "Delete Bot", true);
  await settingsDialog.waitFor({ state: "hidden" });
  await button(page, "Quill").waitFor({ state: "detached" });
  // Group stays intact with Atlas still a member
  await select(page, "Editorial team");
  await page.locator('header [data-cmd="members"]').click();
  const membersDialog = dialog(page, "Group members");
  await membersDialog.waitFor();
  assert.equal(await membersDialog.getByText("Quill", { exact: true }).count(), 0);
  assert.equal(await membersDialog.getByText("Atlas", { exact: true }).count(), 1);
  // Cancel then confirm disbanding the group from the Members dialog
  await clickConfirm(membersDialog, "Disband group", false);
  assert(await membersDialog.isVisible());
  await clickConfirm(membersDialog, "Disband group", true);
  await membersDialog.waitFor({ state: "hidden" });
  await button(page, "Editorial team").waitFor({ state: "detached" });
  // Member Bot Atlas remains intact and open
  await button(page, "Atlas").waitFor();
  // Create another group and disband it from the sidebar context menu
  await sdk.createGroup("Temp room");
  await page.reload();
  await button(page, "Temp room").waitFor();
  await button(page, "Temp room").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Disband group", exact: true }).click();
  const menuPrompt = page.locator("#confirm-dialog");
  await menuPrompt.waitFor();
  await menuPrompt.locator("[data-confirm]").click();
  await menuPrompt.waitFor({ state: "hidden" });
  await button(page, "Temp room").waitFor({ state: "detached" });
  assert.deepEqual((await sdk.listBots()).map(b => b.name), ["Atlas"]);
  assert.deepEqual(await sdk.listGroups(), []);
}, group);

scenario("92-conversation-menu", "Sidebar actions preserve selection and support keyboard, copy and window routes", async page => {
  const atlas = button(page, "Atlas");
  await heading(page, "Atlas").waitFor();
  await page.waitForURL(/#bot\/[^/]+\/[^/]+$/);
  const route = new URL(page.url()).hash;
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => { window.copiedId = value; } } });
    window.open = (...args) => { window.openedArgs = args; };
  });
  const action = name => page.getByRole("menuitem", { name, exact: true });
  await atlas.click({ button: "right" });
  await action("Mark as unread").click();
  assert.equal(await atlas.getAttribute("data-activity"), "unread");
  assert.equal(await page.title(), "(1) Hyperbot");
  await atlas.press("Shift+F10");
  await page.keyboard.press("ArrowUp");
  assert(await action("Delete Bot").evaluate(node => document.activeElement === node && node.classList.contains("danger")));
  await page.keyboard.press("Escape");
  await page.locator('#nav-items [data-cmd="select"][aria-label="Atlas"]:focus').waitFor();
  await button(page, "Actions for Atlas").click();
  await action("Mark as read").click();
  assert.equal(await page.title(), "Hyperbot");
  const room = button(page, "Editorial team");
  for (const [row, hash] of [[atlas, route], [room, "#group/" + await room.getAttribute("data-id")]]) {
    await row.click({ button: "right" });
    await action("Copy conversation ID").click();
    assert.equal(await page.evaluate(() => window.copiedId), hash.split("/").at(-1));
    await row.press("Shift+F10");
    await action("New window").click();
    assert.deepEqual(await page.evaluate(() => window.openedArgs), [hash, "_blank", "noopener"]);
    assert.equal(new URL(page.url()).hash, route);
  }
  await room.click({ button: "right" });
  await action("Mark as unread").click();
  await room.click();
  await heading(page, "Editorial team").waitFor();
  assert.equal(await room.getAttribute("data-activity"), null);
}, group);

scenario("93-sidebar-preview", "Draft preview yields to the last reply and stays scoped to the row", async page => {
  const preview = name => button(page, name).locator(".nav-label");
  await send(page, "First prompt");
  await text(page, "Completed: First prompt").waitFor();
  await message(page).fill("Work in progress");
  await select(page, "Quill");
  assert.equal(await preview("Atlas").getAttribute("data-preview"), "Draft: Work in progress");
  assert.equal(await preview("Quill").getAttribute("data-preview"), null);
  await select(page, "Atlas");
  await message(page).fill("");
  assert.equal(await preview("Atlas").getAttribute("data-preview"), "Completed: First prompt");
  await send(page, "Second prompt");
  await text(page, "Completed: Second prompt").waitFor();
  await select(page, "Quill");
  await page.reload();
  await button(page, "Atlas").locator(".nav-label[data-preview]").waitFor();
  assert.equal(await preview("Atlas").getAttribute("data-preview"), "Completed: Second prompt");
  const latest = await (await page.request.get(new URL("/api/sidebar/bot/" + await button(page, "Atlas").getAttribute("data-id"), page.url()).href)).json();
  assert(latest.id);
  for (const [state, expected] of [[{ edited: { [latest.id]: " ".repeat(170) + "edited" } }, "edited"], [{ hidden: [latest.id] }, null]]) {
    await page.evaluate(async state => {
      const { user } = await (await fetch("/api/overview")).json();
      localStorage.setItem("hyperbot.chat.message-actions." + user.id, JSON.stringify(state));
    }, state);
    const loaded = page.waitForResponse(response => response.url().includes("/api/sidebar/bot/"));
    await page.reload();
    await loaded;
    await page.waitForFunction(expected => (document.querySelector('[aria-label="Atlas"] .nav-label')?.dataset.preview ?? null) === expected, expected);
    assert.equal(await preview("Atlas").getAttribute("data-preview"), expected);
  }
  await attach(page, [file("draft.txt", "draft")]);
  await button(page, "Remove reference draft.txt").waitFor();
  await select(page, "Atlas");
  assert.equal(await preview("Quill").getAttribute("data-preview"), "Draft: draft.txt");
  assert.equal(await preview("Atlas").getAttribute("data-preview"), null);
  await select(page, "Editorial team");
  await message(page).fill("group ".repeat(100));
  await select(page, "Atlas");
  const label = preview("Editorial team");
  assert.match(await label.getAttribute("data-preview"), /^Draft: group/);
  assert(await label.evaluate(node => node.closest("button").scrollWidth <= node.closest("button").clientWidth));
}, group);

scenario("94-sidebar-organize", "Pin, section, hide and restore stay local and survive reload", async page => {
  async function act(name, label) {
    await button(page, name).click({ button: "right" });
    await page.getByRole("menuitem", { name: label, exact: true }).click();
  }
  const actions = button(page, "Actions for Quill");
  await actions.press("Enter");
  await page.getByRole("menuitem", { name: "Pin", exact: true }).press("Enter");
  await page.locator('.nav-more[aria-label="Actions for Quill"]:focus').waitFor();
  const first = page.locator('#nav-items [data-cmd="select"]').first();
  assert.equal(await first.getAttribute("aria-label"), "Quill");
  await act("Editorial team", "Move to");
  await page.getByRole("menuitem", { name: "Create section" }).click();
  await page.getByLabel("Section name").fill("My team");
  await button(page.getByRole("dialog"), "Create").click();
  await act("Atlas", "Move to");
  const choice = name => page.getByRole("menuitemradio", { name, exact: true });
  assert.equal(await choice("Ungrouped").getAttribute("aria-checked"), "true");
  await choice("My team").click();
  await act("Atlas", "Move to");
  assert.equal(await choice("My team").getAttribute("aria-checked"), "true");
  await choice("Ungrouped").click();
  await act("Atlas", "Hide from sidebar");
  assert(await first.evaluate(node => document.activeElement === node));
  await page.reload();
  await button(page, "Quill").waitFor();
  assert.equal(await first.getAttribute("aria-label"), "Quill");
  assert(await button(page, "Atlas").isHidden());
  const section = page.locator("#nav-items section").filter({ hasText: "My team" });
  await button(section, "Editorial team").waitFor();
  await button(page, "Search conversations").click();
  const search = page.getByRole("searchbox", { name: "Find a Bot or group" });
  await search.fill("atlas");
  await act("Atlas", "Show in sidebar");
  await search.fill("");
  await button(page, "Atlas").waitFor();
  await act("Quill", "Unpin");
  await act("Editorial team", "Move to");
  await choice("Ungrouped").click();
  assert.equal(await section.count(), 0);
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw Error("unavailable"); }; });
  await act("Quill", "Pin");
  assert.equal(await first.getAttribute("aria-label"), "Quill");
  await select(page, "Quill");
}, group);

scenario("95-compact-navigation", "Search restores focus and Create respects omitted groups", async page => {
  const toggle = button(page, "Search conversations");
  const search = page.getByRole("searchbox", { name: "Find a Bot or group" });
  assert(await search.isHidden());
  await toggle.click();
  assert(await search.evaluate(node => document.activeElement === node));
  await search.fill("Quill");
  await search.press("Escape");
  assert(await search.isHidden());
  assert(await toggle.evaluate(node => document.activeElement === node));
  await button(page, "Atlas").waitFor();
  await toggle.click();
  await button(page, "Create").click();
  assert(await search.isHidden());
  await page.getByRole("menuitem", { name: "New Bot" }).waitFor();
  assert.equal(await page.getByRole("menuitem", { name: "New group" }).count(), 0);
  await page.keyboard.press("Escape");
  assert(await button(page, "Create").evaluate(node => document.activeElement === node));
}, { disable: "group-chat" });

scenario("96-group-collage", "Visible rows use member faces and stable Bot shapes across color schemes", async page => {
  const room = button(page, "Editorial team");
  await room.locator(".collage > .user").waitFor();
  assert.equal(await room.locator(".collage > .bot").count(), 2);
  // Read the live nodes in one task. Inbox refresh can replace a locator's
  // resolved handles between selection and style evaluation.
  const shapes = () => page.evaluate(() => Array.from(
    document.querySelectorAll('#nav-items [data-kind="bot"] > .avatar'), node => getComputedStyle(node).borderRadius));
  const light = await shapes();
  assert.equal(new Set(light).size, 2);
  assert.equal(await page.locator("html").getAttribute("data-appearance"), "light");
  const settings = await sheet(page, "Chat settings", "Chat settings");
  await settings.getByText("Dark", { exact: true }).click();
  assert.equal(await page.locator("html").getAttribute("data-appearance"), "dark");
  await page.keyboard.press("Escape");
  assert.deepEqual(await shapes(), light);
  await select(page, "Editorial team");
  const panel = await sheet(page, /^Members/, "Group members");
  for (const name of ["Atlas", "Quill"]) {
    const face = panel.locator(".member-list li").filter({ has: button(page, "Remove " + name) }).locator(".avatar");
    assert.deepEqual(await face.evaluate(botAppearance), await button(page, name).locator(".avatar").evaluate(botAppearance));
    await button(panel, "Remove " + name).click();
    await panel.getByRole("option", { name }).waitFor({ state: "attached" });
  }
  await room.locator(".avatar.group:not(.collage)").waitFor();
  assert.equal(await room.locator(".avatar.group").innerText(), "#");
}, members);

scenario("97-composer-actions", "The mobile composer offers uploads and eligible handoffs above the plus button", async (page, { atlas }) => {
  await button(page, "Open navigation").click();
  await select(page, "Editorial team");
  await message(page).pressSequentially("@Atl");
  await page.getByRole("option", { name: "Atlas", exact: true }).click();
  const plus = button(page, "Message actions");
  const menu = page.getByRole("menu", { name: "Message actions" });
  await plus.press("Enter");
  const box = await menu.boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 320 && box.y + box.height <= (await plus.boundingBox()).y);
  await page.keyboard.press("ArrowDown");
  assert(await menu.getByRole("menuitem", { name: "Hand off to" }).evaluate(n => n === document.activeElement));
  await page.keyboard.press("Escape");
  assert(await plus.evaluate(n => n === document.activeElement));
  await plus.click();
  await message(page).click();
  await menu.waitFor({ state: "detached" });
  await plus.click();
  await menu.getByRole("menuitem", { name: "Hand off to" }).click();
  const handoff = page.getByRole("menu", { name: "Hand off to" });
  assert(await handoff.getByRole("menuitem", { name: "Back" }).evaluate(n => n === document.activeElement));
  await handoff.getByRole("menuitem", { name: "Quill" }).click();
  await button(page, "Cancel handoff to Quill").waitFor();
  assert(await message(page).evaluate(n => n === document.activeElement));
  await plus.click();
  const chooser = page.waitForEvent("filechooser");
  await menu.getByRole("menuitem", { name: "Attach files" }).click();
  await (await chooser).setFiles([file("notes.txt", "Hello")]);
  await button(page, "Remove reference notes.txt").waitFor();
  await button(page, "Remove mention of Atlas").click();
  await plus.click();
  assert.equal(await menu.getByRole("menuitem", { name: "Hand off to" }).count(), 0);
  await page.keyboard.press("Escape");
  await message(page).pressSequentially("@Atl");
  await page.getByRole("option", { name: "Atlas", exact: true }).click();
  await plus.click();
  await menu.waitFor();
  await page.evaluate(id => { location.hash = "#bot/" + id; }, atlas.id);
  await page.getByRole("heading", { name: "Atlas", level: 1, exact: true }).waitFor();
  await menu.waitFor({ state: "detached" });
}, { ...members, viewport: { width: 320, height: 780 } });
