import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { replyToModelCatalog, modelReply } from "../../../tests/support/openai.mjs";
import { launchStack, testDirectory } from "../../../tests/support/process.mjs";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const adminToken = "hyperbot-traj-owner-fixture";
const workerToken = "hyperbot-traj-worker-fixture";
const accessKey = "hyperbot-traj-access-fixture";

function startEchoModel(t) {
  const server = createServer(async (request, response) => {
    if (replyToModelCatalog(request, response)) return;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const system = body.messages.find(({ role }) => role === "system")?.content ?? "";
    if (system.startsWith("Write a brief opening line")) {
      modelReply(response, body, { role: "assistant", content: "" }, { id: "opening", model: body.model });
      return;
    }
    modelReply(response, body, { role: "assistant", content: "Ready for trajectory inspection." }, {
      id: "reply",
      model: "traj-ui-fixture",
      usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
    });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve(`http://127.0.0.1:${server.address().port}/v1`)));
}

test("Chat renders opt-in Trajectory waterfall, filters, step inspector, redaction, and live active step metadata", { timeout: 60_000 }, async (t) => {
  const modelBase = await startEchoModel(t);
  const directory = await testDirectory(t, "hyperbot-chat-trajectory-");
  const database = join(directory, "hyperbot.db");
  const { client: admin, server } = await launchStack(t, {
    model: { name: "traj-ui-fixture", url: modelBase, key: "test-key" },
    database,
    profile: "application",
    tokens: { api: adminToken, worker: workerToken },
  });

  const user = await admin.createUser("Trajectory Tester");
  const entry = await admin.createApplication("Chat Trajectory Test", ["bots", "groups"]);
  const credential = await admin.issueAppCredential(entry.id, user.id);
  const client = new HyperbotClient(server.address, credential);

  const bot = await client.createBot("Tracer", "Reply concisely.");
  const conv = await client.createConversation(bot.id);

  // Run 1: Fast normal run
  const fastRun = await client.sendMessage(conv.id, "Fast baseline turn", randomUUID());
  assert.equal((await client.waitForRun(fastRun.id, undefined, t.signal)).state, "succeeded");

  // Run 2: Seeded diagnostic run with Slow (>10s), Loops (>6 tools), Compaction, Steering, Subagent + redacted secret
  const slowRun = await client.sendMessage(conv.id, "Heavy diagnostic run", randomUUID());
  assert.equal((await client.waitForRun(slowRun.id, undefined, t.signal)).state, "succeeded");

  const activeRunId = `run-live-${randomUUID().slice(0, 8)}`;
  const childRunId = `run-sub-${randomUUID().slice(0, 8)}`;
  const db = new DatabaseSync(database);
  try {
    const baseMs = Date.now() - 18_000;
    db.prepare("DELETE FROM events WHERE run_id = ?").run(slowRun.id);
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(slowRun.id, new Date(baseMs).toISOString());
    db.prepare("INSERT INTO events(run_id, state, at, kind, payload) VALUES (?, '', ?, 'run.output_changed', ?)")
      .run(slowRun.id, new Date(baseMs + 2_200).toISOString(), JSON.stringify({ kind: "append", text: "Hello" }));
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'succeeded', ?, 'run.state_changed')").run(slowRun.id, new Date(baseMs + 13_500).toISOString());

    db.prepare(`INSERT INTO agent_model_calls(run_id, execution_id, call_id, usage, attempt, purpose, model_id, started_at, denied)
      VALUES (?, 'exec-ui', 'compact-ui', ?, 0, 'context_compaction', 'traj-ui-fixture', ?, 0)`)
      .run(slowRun.id, JSON.stringify({ status: "known", input_tokens: 1200, output_tokens: 200 }), baseMs + 150);
    db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'model', 'exec-ui/compact-ui', ?, ?)")
      .run(slowRun.id, baseMs + 150, baseMs + 4_150);

    for (let i = 0; i < 7; i++) {
      const tcId = `ui-tc-${i}-${randomUUID().slice(0, 6)}`;
      const start = baseMs + 4_300 + i * 900;
      db.prepare(`INSERT INTO tool_calls(id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, content, attempt, effect)
        VALUES (?, ?, 'cont', ?, ?, 'local_bash', '1', ?, 'complete', 'ok', 0, 'write')`)
        .run(tcId, slowRun.id, `ui-int-${i}`, `ui-mc-${i}`, JSON.stringify({ cmd: `rg -n pattern_${i}`, api_key: "sk-ui-secret-do-not-show" }));
      db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'tool', ?, ?, ?)")
        .run(slowRun.id, tcId, start, start + 750);
    }

    db.prepare(`INSERT INTO run_steering(id, run_id, attempt, request_key, text, created_at, received_at)
      VALUES (?, ?, 0, ?, 'Skip slow tests', ?, ?)`)
      .run(`ui-steer-${randomUUID().slice(0, 6)}`, slowRun.id, randomUUID(), new Date(baseMs + 6_000).toISOString(), new Date(baseMs + 6_200).toISOString());

    db.prepare(`INSERT INTO runs(id, bot_id, conversation_id, input, state, request_key, owner_id, application_id, parent_run_id)
      VALUES (?, ?, ?, 'Delegated check', 'succeeded', ?, ?, ?, ?)`)
      .run(childRunId, bot.id, conv.id, randomUUID(), user.id, entry.id, slowRun.id);
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(childRunId, new Date(baseMs + 10_500).toISOString());
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'succeeded', ?, 'run.state_changed')").run(childRunId, new Date(baseMs + 13_000).toISOString());

    // Active running run for live step metadata badge test
    const liveStart = Date.now() - 2_500;
    db.prepare(`INSERT INTO runs(id, bot_id, conversation_id, input, state, request_key, owner_id, application_id)
      VALUES (?, ?, ?, 'Live build task', 'running', ?, ?, ?)`)
      .run(activeRunId, bot.id, conv.id, randomUUID(), user.id, entry.id);
    db.prepare("INSERT INTO events(run_id, state, at, kind) VALUES (?, 'running', ?, 'run.state_changed')").run(activeRunId, new Date(liveStart).toISOString());
    const liveTc = `ui-live-tc-${randomUUID().slice(0, 6)}`;
    db.prepare(`INSERT INTO tool_calls(id, run_id, continuation, interrupt_id, model_call_id, name, version, parameters, status, attempt, effect)
      VALUES (?, ?, 'cont', 'live-int', 'live-mc', 'local_bash', '1', ?, 'executing', 0, 'write')`)
      .run(liveTc, activeRunId, JSON.stringify({ cmd: "pnpm test" }));
    db.prepare("INSERT OR REPLACE INTO step_timing(run_id, kind, step_id, started_ms, finished_ms) VALUES (?, 'tool', ?, ?, NULL)")
      .run(activeRunId, liveTc, liveStart + 300);
  } finally {
    db.close();
  }

  const chat = createChatApp({ baseUrl: server.address, accessKey, credential });
  t.after(() => chat.close());
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);

  await page.goto(`${website}/#bot/${bot.id}/${conv.id}`);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator('#connection-state[data-status="connected"]').waitFor();

  // Live progress stays readable while diagnostics remain available on demand.
  const liveBadge = page.locator(`[data-live-status="${activeRunId}"]`);
  await liveBadge.waitFor();
  await page.waitForFunction(
    (id) => {
      const el = document.querySelector(`[data-live-status="${id}"]`);
      return !!el && el.textContent === "Running a command…";
    },
    activeRunId,
  );

  const disclosure = page.locator(`button[data-cmd=steps][data-id="${activeRunId}"]`);
  await disclosure.click();
  const inline = page.locator(`#steps-${activeRunId}`);
  await inline.getByText("local bash").waitFor();
  assert.doesNotMatch(await inline.innerText(), /pnpm test/);
  await disclosure.click();
  assert.equal(await inline.isVisible(), false);
  const meta = page.locator(`[data-live-meta="${activeRunId}"]`);
  assert.equal(await meta.isVisible(), false);
  await page.getByLabel("Task details").click();
  await meta.waitFor();
  assert.match(await meta.innerText(), /local_bash \(/);
  await page.getByLabel("Task details").click();

  const update = new DatabaseSync(database);
  try {
    update.prepare(`INSERT INTO connector_accounts (id, owner_id, toolkit, auth_config_id, remote_account_id, status, connected_at, account_label)
      VALUES ('fixture-gmail', ?, 'gmail', 'private-config', 'private-remote', 'active', ?, 'a***@example.test')`).run(user.id, new Date().toISOString());
    update.prepare(`UPDATE tool_calls SET name = 'read_gmail_tool', binding = 'connected:fixture-gmail', connector_source = 'hyperbot'
      WHERE run_id = ?`).run(activeRunId);
  } finally { update.close(); }
  const title = "Gmail · Hyperbot connector · a***@example.test";
  await page.waitForFunction(([id, title]) => document.querySelector(`[data-live-status="${id}"]`)?.textContent === title, [activeRunId, title]);
  await disclosure.click();
  await inline.getByText(title).waitFor();
  assert.doesNotMatch(await inline.innerText(), /private-remote|private-config/);
  await disclosure.click();
  const settings = page.getByRole("button", { name: "Chat settings" });
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  assert.deepEqual(await page.locator("#nav-utilities button").evaluateAll(items => items.map(b => b.dataset.cmd)),
    ["inbox", "automations"]);
  await page.setViewportSize({ width: 667, height: 320 });
  // A docked inspector must not cover the conversation when the viewport narrows.
  await page.locator("#bot-inspector").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Open navigation" }).click();
  const usage = nav.getByRole("button", { name: "Model usage" });
  const trajectory = nav.getByRole("button", { name: "Trajectory", exact: true });
  for (const control of [page.locator("#nav-items [aria-current]"), settings,
    page.getByRole("button", { name: "Sign out" })]) {
    await control.click({ trial: true });
    assert(await control.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.x + 10, r.y + r.height / 2));
    }));
  }
  await settings.focus();
  await settings.press("Enter");
  await trajectory.click({ trial: true });
  await usage.press("Enter");
  const report = page.getByRole("dialog", { name: "Model usage" });
  await report.locator(".usage-totals").waitFor();
  assert.equal(await report.locator("progress").count(), 0);
  const old = Promise.withResolvers();
  const issued = Promise.withResolvers();
  const done = Promise.withResolvers();
  await page.route("**/api/schedules", route => route.fulfill({ json: [
    { id: "s", name: "Daybreak", check: { configured: { checks: 9, wakes: 2 } } },
  ] }));
  await page.route("**/api/usage**", async route => {
    const query = new URL(route.request().url()).searchParams;
    assert.equal(query.get("series"), "day");
    const day = query.get("to");
    const from = query.get("from");
    const group = query.get("groupBy");
    const stale = group === "source" && from === day.slice(0, 8) + "01" && !issued.started;
    if (stale) { issued.started = true; issued.resolve(); await old.promise; }
    const key = stale ? "stale" : group === "source" ? "user" : group === "routine" ? "schedule:s" : "flash";
    const row = { key, calls: 1, inputTokens: 7, outputTokens: 3, deniedCalls: 0, cachedInputTokens: group === "source" ? 0 : null };
    await route.fulfill({ json: { totals: row, buckets: [row], series: [{ ...row, day }],
      limits: [{ scope: "user", period: "week", usedTokens: 10, tokens: 40, resetsAt: day }] } });
    if (stale) done.resolve();
  });
  const tab = name => report.getByRole("tab", { name });
  await tab("By Bot").press("ArrowRight");
  await issued.promise;
  const period = report.getByRole("combobox", { name: "Period" });
  await period.selectOption("seven");
  await report.getByRole("rowheader", { name: "You" }).waitFor();
  old.resolve();
  await done.promise;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await report.getByRole("cell").last().innerText(), "0");
  assert.equal(await report.getByText("stale").count(), 0);
  assert.equal(await report.getByRole("progressbar").evaluate(el => el.position), 0.25);
  assert.equal(await report.getByRole("img", { name: "Daily reported tokens" }).getAttribute("viewBox"), "0 0 70 100");
  await tab("By routine").click();
  await report.getByRole("rowheader", { name: /Daybreak .*9 checks .*2 wakes/ }).waitFor();
  await tab("By model").click();
  await period.selectOption("week");
  await report.getByRole("rowheader", { name: "flash" }).waitFor();
  assert.equal(await report.getByRole("cell").last().innerText(), "—");
  await page.unroute("**/api/usage**");
  await page.unroute("**/api/schedules");
  await page.setViewportSize({ width: 320, height: 550 });
  assert(await report.evaluate(el => el.scrollWidth === el.clientWidth));
  await report.getByRole("button", { name: "Close" }).click();
  await settings.click();
  await trajectory.click();
  await page.getByRole("dialog", { name: "Trajectory" }).locator(".trajectory-kpis").waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 800 });

  // 2. Open opt-in Trajectory dialog from settings
  await settings.click();
  const response = page.waitForResponse(r => r.url().includes("/api/trajectory?"));
  await trajectory.click();
  const dialog = page.getByRole("dialog", { name: "Trajectory" });
  await dialog.waitFor();

  // Summary KPIs & Time by category bars
  await dialog.locator(".trajectory-kpis").waitFor();
  await dialog.getByText("Cumulative step time by category", { exact: true }).waitFor();
  assert(await dialog.locator(".cat-row").count() >= 2, "Expected cumulative time-by-category bars");

  // 3. Test all 5 filters
  for (const label of ["Slow (>10s)", "Loops (>6 tools)", "Compaction", "Steering", "Runs with subagents"]) {
    const chip = dialog.getByRole("button", { name: new RegExp(`^${label.replace(/[.*+?^$()|[\]\\]/g, "\\$&")}`) });
    await chip.waitFor();
  }

  // The live run can cross 10s while navigating. Compare the exact IDs against this report.
  const snapshot = await (await response).json();
  const expected = snapshot.runs.filter(run => run.durationMs > 10_000).map(run => run.runId).sort();
  assert(expected.includes(slowRun.id));
  assert(!expected.includes(fastRun.id));
  for (const id of [slowRun.id, fastRun.id]) {
    const row = dialog.locator(`[data-traj-run="${id}"]`);
    await row.locator("[data-select-run]").click();
    const span = row.locator(".wf-row").last();
    const name = await span.locator(".wf-name").innerText();
    await span.click();
    assert.equal(await span.getAttribute("aria-selected"), "true");
    assert((await dialog.locator(".trajectory-inspector").innerText()).includes(name));
  }
  const slowChip = dialog.locator('[data-traj-filter="slow"]');
  await slowChip.click();
  assert.equal(await slowChip.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await dialog.locator(".trajectory-run").evaluateAll(rows => rows.map(row => row.dataset.trajRun).sort()), expected);
  assert.equal(await dialog.locator(`.trajectory-run[data-traj-run="${slowRun.id}"]`).count(), 1);

  // Combine with "Loops (>6 tools)" and "Compaction" -> still matches slowRun
  await dialog.locator('[data-traj-filter="loops"]').click();
  await dialog.locator('[data-traj-filter="compaction"]').click();
  assert.equal(await dialog.locator(".trajectory-run").count(), 1);

  // 4. Interactive waterfall & click-to-inspect step details with secret redaction
  const toolRow = dialog.locator(".wf-row", { hasText: "local_bash" }).first();
  await toolRow.waitFor();
  for (const selector of [".cat-fill", ".wf-bar"]) {
    const bars = await dialog.locator(selector).evaluateAll(items => items.map(el => ({
      width: el.getBoundingClientRect().width, track: el.parentElement.getBoundingClientRect().width,
      offset: el.getBoundingClientRect().left - el.parentElement.getBoundingClientRect().left,
    })));
    assert.ok(bars.some(b => b.width > 0 && b.width < b.track));
    if (selector === ".wf-bar") assert.ok(bars.some(b => b.offset > 3));
  }
  await toolRow.click();
  const inspector = dialog.locator(".trajectory-inspector");
  await inspector.waitFor();
  const inspectorText = await inspector.textContent();
  assert(inspectorText?.includes("local_bash"), "Expected inspector to show selected tool");
  assert(inspectorText?.includes("rg -n pattern_0"), "Expected inspector to show safe tool argument");
  assert(inspectorText?.includes("[REDACTED]"), "Expected inspector to show redacted marker");
  assert(!inspectorText?.includes("sk-ui-secret-do-not-show"), "Raw secret must never appear in UI inspector");

  // Step inspector stays beside the waterfall and fully in view on a 1280x800 desktop viewport
  await page.setViewportSize({ width: 1280, height: 800 });
  const inViewport = (locator) => locator.evaluate((n) => {
    const r = n.getBoundingClientRect();
    const d = n.closest("dialog");
    return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && d.scrollTop === 0;
  });
  assert(await dialog.locator(".trajectory-split").evaluate((n) => getComputedStyle(n).gridTemplateColumns.split(" ").length === 2),
    "Expected waterfall and step inspector side by side on desktop");
  assert(await inViewport(inspector), "Expected step inspector fully visible without scrolling the dialog at 1280x800");
  assert(await inViewport(toolRow), "Expected clicked span to stay visible at 1280x800");
  for (const sel of [".trajectory-kpis", ".trajectory-categories", ".trajectory-filters"]) {
    assert(await inViewport(dialog.locator(sel)), `Expected ${sel} visible at 1280x800`);
  }
  const inspectorBox = await inspector.boundingBox();
  const rowsBox = await dialog.locator(".wf-rows").boundingBox();
  assert(inspectorBox.x >= rowsBox.x + rowsBox.width, "Expected inspector to the right of the waterfall");

  // Clear filters restores all runs in conversation
  await dialog.locator("[data-traj-clear]").click();
  assert(await dialog.locator(".trajectory-run").count() >= 3, "Expected all runs restored after clearing filters");
});

test("connector step status stays on one line on phone and desktop", async t => {
  const { stepList } = await import("../dist/ui/trajectory.js");
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const connector = { toolkit: "github", accountLabel: "Account #" + "a".repeat(64), source: "hyperbot" };
  const spans = [["failed", "read"], ["pending", "write"], ["pending", "user_input"]].map(([status, effect]) =>
    ({ status, effect, kind: "tool", category: "GITHUB_NATIVE_LIST_REPOSITORIES", durationMs: 1270, connector }));
  await page.setContent('<div class="step-panel">' + stepList({ spans }) + '</div>');
  await page.addStyleTag({ path: new URL("../public/chat.css", import.meta.url).pathname });
  for (const width of [260, 320, 1024]) {
    await page.setViewportSize({ width, height: 640 });
    const rows = await page.locator(".step-panel li").evaluateAll(items => items.map(row => {
      const status = row.querySelector("span.muted");
      return [status.textContent, status.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(status).lineHeight)),
        row.scrollWidth <= row.clientWidth, !!row.querySelector(".step-source")];
    }));
    assert.deepEqual(rows, ["failed", "Awaiting approval", "Awaiting answer"].map(text => [text, true, true, true]));
  }
});
