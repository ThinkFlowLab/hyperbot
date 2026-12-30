import assert from "node:assert/strict";
import test from "node:test";
import { get as httpGet } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    httpGet(url, { headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}
import { chromium } from "playwright";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";
import katex from "katex";
import { renderMarkdown, renderMarkdownUncached, renderStreamPreview, updateStreamPreview } from "../dist/ui/markdown.js";

test("initial and incremental stream previews preserve a full history cache", t => {
  const math = t.mock.method(katex, "renderToString");
  const oldest = "History $x+1$";
  const expected = renderMarkdown(oldest);
  for (let i = 1; i < 512; i++) renderMarkdown("History " + i);
  const target = { toggleAttribute() {} };
  renderStreamPreview("**draft**");
  for (let i = 0; i < 20; i++) updateStreamPreview(target, "**draft** " + i);
  assert.match(target.innerHTML, /<strong>draft<\/strong> 19/);
  assert.equal(renderMarkdown(oldest), expected);
  assert.equal(math.mock.callCount(), 1, "the oldest completed message should still be cached");
});

test("renderMarkdown LRU cache matches renderMarkdownUncached across rich and large inputs", () => {
  const sample = [
    "# Heading",
    "",
    "Paragraph with **bold**, _italic_, `code`, and [link](https://example.com/a?x=1&y=2).",
    "",
    "- Item 1",
    "- Item 2",
    "",
    "| Col A | Col B |",
    "| --- | ---: |",
    "| <script>alert(1)</script> | 42 |",
    "",
    "```js",
    "const x = 1 + 2;",
    "```",
  ].join("\n");

  const uncached = renderMarkdownUncached(sample);
  const first = renderMarkdown(sample);
  const second = renderMarkdown(sample);
  assert.equal(first, uncached);
  assert.equal(second, uncached);

  // Inputs larger than the cache threshold (>64 KiB) still render identically.
  const huge = "line **bold**\n".repeat(6000);
  assert.equal(renderMarkdown(huge), renderMarkdownUncached(huge));
});

test("mountAssets serves ETag, 304 Not Modified, and gzip for compressible chat assets", async (t) => {
  const store = new Store(":memory:");
  const base = createApi({
    store,
    token: "asset-perf-token",
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    logger: false,
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "ok" }; } },
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ port: 0, host: "127.0.0.1" });
  const chat = createChatApp({ baseUrl, credential: "asset-perf-token", accessKey: "asset-perf-key" });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });

  const plain = await rawGet(website + "/main.js", { "accept-encoding": "identity" });
  assert.equal(plain.statusCode, 200);
  assert.equal(plain.headers["cache-control"], "no-cache");
  assert.ok(typeof plain.headers.etag === "string" && plain.headers.etag.length > 4);
  assert.match(String(plain.headers.vary ?? ""), /accept-encoding/i);
  assert.equal(plain.headers["content-encoding"], undefined);

  const notModified = await rawGet(website + "/main.js", { "if-none-match": String(plain.headers.etag) });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.body.byteLength, 0);

  const gzipped = await rawGet(website + "/main.js", { "accept-encoding": "gzip, deflate" });
  assert.equal(gzipped.statusCode, 200);
  assert.equal(gzipped.headers["content-encoding"], "gzip");
  assert.ok(gzipped.body.byteLength < plain.body.byteLength);
  assert.equal(gunzipSync(gzipped.body).toString("utf8"), plain.body.toString("utf8"));
  for (const file of ["/main.js", "/chat.css", "/shared/view.js"]) {
    const source = await rawGet(website + file);
    const br = await rawGet(website + file, { "accept-encoding": "gzip, br" });
    assert.equal(br.headers["content-encoding"], "br");
    assert.equal(br.headers.etag, source.headers.etag);
    assert.deepEqual(brotliDecompressSync(br.body), source.body);
    const cached = await rawGet(website + file, {
      "accept-encoding": "br", "if-none-match": source.headers.etag,
    });
    assert.equal(cached.statusCode, 304);
    assert.match(cached.headers.vary, /accept-encoding/i);
  }
  for (const [header, expected] of [
    ["br;q=0, gzip", "gzip"], ["br;q=0.3, gzip;q=0.7", "gzip"], ["gzip;q=0, *;q=1", "br"],
    ["br;q=0.5, identity", undefined], ["gzip;q=0, br;q=0", undefined],
  ]) {
    const res = await rawGet(website + "/main.js", { "accept-encoding": header });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-encoding"], expected);
  }
  assert.equal((await rawGet(website + "/main.js", { "accept-encoding": "*;q=0" })).statusCode, 406);
});

test("asset edits invalidate precompressed variants and HTML retains the runtime import map", async t => {
  const { openLocalApp, mountAssets } = await import("../../../packages/local-app/dist/index.js");
  const { app } = openLocalApp({ baseUrl: "http://127.0.0.1:1", credential: "fixture", accessKey: "test" }, "test");
  t.after(() => app.close());
  const dir = await mkdtemp(join(tmpdir(), "asset-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = pathToFileURL(join(dir, "edit.js"));
  const original = await readFile(new URL("../dist/ui/main.js", import.meta.url));
  await writeFile(file, original);
  mountAssets(app, {
    "/edit.js": [file, "text/javascript"],
    "/": [new URL("../public/index.html", import.meta.url), "text/html"],
  }, new URL("../dist/encoded/", import.meta.url));
  const website = await app.listen({ port: 0, host: "127.0.0.1" });
  const get = url => rawGet(website + url, { "accept-encoding": "br, gzip" });
  const first = await get("/edit.js");
  assert.equal(first.headers["content-encoding"], "br");
  const edited = Buffer.concat([original, Buffer.from("\n// new build")]);
  await writeFile(file, edited);
  const next = await get("/edit.js");
  assert.notEqual(first.headers.etag, next.headers.etag);
  assert.equal(next.headers["content-encoding"], "gzip");
  assert.deepEqual(gunzipSync(next.body), edited);
  const html = await rawGet(website + "/", { "accept-encoding": "br" });
  assert.match(html.body.toString(), /<script type="importmap">/);
  assert.doesNotMatch(html.body.toString(), /<!-- shared-imports -->/);
});

test("streaming deltas avoid full #chat-log reload storms and thread switches coalesce SSE reconnects", { timeout: 45_000 }, async (t) => {
  const token = "perf-stream-token";
  const accessKey = "perf-stream-key";
  const store = new Store(":memory:");
  const chunks = Array.from({ length: 40 }, (_, i) => `Chunk ${i + 1} with **bold** text. `);
  const fullReply = chunks.join("");
  const finalRead = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());

  const base = createApi({
    store,
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    logger: false,
    runtime: {
      async execute(request, target) {
        if (request.input === "Stream test") {
          for (const chunk of chunks) {
            target?.onOutput?.(chunk);
            await new Promise((r) => setTimeout(r, 8));
          }
          return { protocol: 1, runId: request.runId, output: fullReply };
        }
        return { protocol: 1, runId: request.runId, output: "Seeded reply" };
      },
    },
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ port: 0, host: "127.0.0.1" });
  const sdk = new HyperbotClient(baseUrl, token);
  const botA = await sdk.createBot("Alpha", "Be helpful.");
  const botB = await sdk.createBot("Beta", "Be helpful.");
  const convA = await sdk.createConversation(botA.id);
  const seedRun = await sdk.sendMessage(convA.id, "Hello", "seed-a-1");
  while (!["succeeded", "failed"].includes((await sdk.getRun(seedRun.id)).state)) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const group = await sdk.createGroup("Room One");
  await sdk.addGroupMember(group.id, "bot", botA.id);

  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  chat.addHook("onSend", async (req, _reply, payload) => {
    if (req.url.endsWith("/runs") && typeof payload === "string" && payload.includes('"output":"Chunk 1')) {
      finalRead.resolve();
      await release.promise;
    }
    return payload;
  });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, locale: "en-US" });
  page.setDefaultTimeout(10_000);

  await page.addInitScript(() => {
    window.__perfCounters = { chatLogInnerHtmlSets: 0, streamOutputInnerHtmlSets: 0 };
    const orig = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(Element.prototype, "innerHTML", {
      get() { return orig.get.call(this); },
      set(val) {
        if (this.id === "chat-log") window.__perfCounters.chatLogInnerHtmlSets++;
        else if (this.hasAttribute && this.hasAttribute("data-stream-output")) window.__perfCounters.streamOutputInnerHtmlSets++;
        return orig.set.call(this, val);
      },
      configurable: true,
    });
  });

  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#chat-log .turn").first().waitFor();
  await page.waitForTimeout(150);

  const previews = await page.evaluate(async () => {
    const input = document.querySelector("#message-text");
    const label = document.querySelector('[aria-label="Alpha"] .nav-label');
    const observer = new MutationObserver(() => {});
    observer.observe(label, { attributes: true, attributeFilter: ["data-preview"] });
    const edit = value => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    for (let i = 1; i <= 25; i++) edit("Example " + i);
    const writes = observer.takeRecords().length;
    await new Promise(resolve => requestAnimationFrame(resolve));
    const last = label.dataset.preview;
    edit("");
    observer.disconnect();
    return { writes, last, cleared: label.dataset.preview };
  });
  assert.equal(previews.writes, 1);
  assert.equal(previews.last, "Draft: Example 25");
  assert.equal(previews.cleared, "Seeded reply");

  // Measure streaming in 1:1 chat
  await page.evaluate(() => { window.__perfCounters = { chatLogInnerHtmlSets: 0, streamOutputInnerHtmlSets: 0 }; });
  await page.locator("#message-text").fill("Stream test");
  await page.locator("#send-message").click();
  try {
    await Promise.race([finalRead.promise, new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Missing final snapshot")), 10000).unref();
    })]);
    // Simulate the final snapshot travelling over a slow connection after the stream was cleared.
    await page.waitForTimeout(200);
    const preview = page.locator("#chat-log .turn").nth(1).locator("[data-stream-output]");
    assert.ok(await preview.isVisible(), "the streamed reply disappeared before the final snapshot arrived");
    assert.match(await preview.textContent(), /Chunk 1 /);
    assert.equal(await preview.locator("strong").first().textContent(), "bold");
  } finally { release.resolve(); }
  await page.locator("#chat-log .turn").nth(1).locator(".message-text.markdown:not([data-stream-output])").filter({ hasText: "Chunk 40 with bold text." }).waitFor();
  await page.waitForTimeout(150);
  const streamCounts = await page.evaluate(() => window.__perfCounters);
  assert.ok(streamCounts.chatLogInnerHtmlSets <= 5,
    `expected <= 5 full #chat-log rebuilds during 40-chunk stream, got ${streamCounts.chatLogInnerHtmlSets}`);
  assert.ok(streamCounts.streamOutputInnerHtmlSets >= 1,
    `expected incremental [data-stream-output] updates, got ${streamCounts.streamOutputInnerHtmlSets}`);

  // Switch away and back to Alpha: completed run artifacts should be cached and SSE should not open an actions-only intermediate stream
  const requests = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith("/api/")) requests.push(url.pathname + url.search);
  });

  await page.locator("#nav-items button", { hasText: "Room One" }).click();
  await page.locator("#chat-log").waitFor();
  await page.waitForTimeout(150);
  await page.locator("#nav-items button", { hasText: "Alpha" }).first().click();
  await page.locator("#chat-log .turn").nth(1).waitFor();
  await page.waitForTimeout(150);

  const intermediateActionsOnlySse = requests.filter((p) => p === "/api/events/stream?sub=%2Fapi%2Factions%2Fevents%7C0");
  assert.equal(intermediateActionsOnlySse.length, 0,
    `expected no intermediate actions-only SSE reconnect on switch, saw ${intermediateActionsOnlySse.length}`);
  const alphaArtifactRefetches = requests.filter((p) => p === `/api/runs/${seedRun.id}/artifacts`);
  assert.equal(alphaArtifactRefetches.length, 0,
    `expected completed 1:1 run artifacts to be served from cache on switch back, saw ${alphaArtifactRefetches.length}`);
});

test("initial load defers modal/sheet JS modules until opened and thread switches/updates preserve DOM nodes", { timeout: 45_000 }, async (t) => {
  const token = "perf-r2-token";
  const accessKey = "perf-r2-key";
  const store = new Store(":memory:");

  const base = createApi({
    store,
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    logger: false,
    runtime: {
      async execute(request, target) {
        if (request.input === "Second turn") {
          target?.onOutput?.("Streaming second turn...");
          await new Promise((r) => setTimeout(r, 20));
          return { protocol: 1, runId: request.runId, output: "Completed second turn." };
        }
        return { protocol: 1, runId: request.runId, output: "Completed first turn." };
      },
    },
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ port: 0, host: "127.0.0.1" });
  const sdk = new HyperbotClient(baseUrl, token);
  const botA = await sdk.createBot("Alpha", "Be helpful.");
  const botB = await sdk.createBot("Beta", "Be helpful.");
  const convA = await sdk.createConversation(botA.id);
  const firstRun = await sdk.sendMessage(convA.id, "First turn", "r2-seed-1");
  while (!["succeeded", "failed"].includes((await sdk.getRun(firstRun.id)).state)) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, locale: "en-US" });
  page.setDefaultTimeout(10_000);

  const loadedJs = new Set();
  const initialReads = [];
  page.on("request", (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.endsWith(".js")) loadedJs.add(pathname);
    if (pathname.startsWith(`/api/conversations/${convA.id}/`) && /\/(chat|runs)$/.test(pathname)) {
      initialReads.push(new URL(req.url()));
    }
  });

  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#chat-log .turn").first().waitFor();
  await page.waitForTimeout(100);

  assert.equal(initialReads.length, 1, "initial history and run cursor use one browser request");
  assert.equal(initialReads[0].searchParams.get("includeEventCursor"), "1");
  assert.equal(initialReads[0].searchParams.get("includeChat"), "1");
  const legacy = await page.request.get(website + `/api/conversations/${convA.id}/runs?includeEventCursor=1`);
  assert.equal(legacy.status(), 200);
  assert.equal("page" in await legacy.json(), false);

  // Deferred modal/sheet modules must not be eagerly loaded on startup
  const deferred = [
    "/settings.js",
    "/automation-settings.js",
    "/permissions.js",
    "/usage.js",
    "/vault.js",
    "/gmail.js",
    "/harness-check.js",
    "/workspace.js",
    "/memory-import.js",
    "/location.js",
    "/steering.js",
  ];
  for (const mod of deferred) {
    assert.equal(loadedJs.has(mod), false, `expected ${mod} to be lazy-loaded, not fetched on initial load`);
  }

  // Tag first turn DOM node and verify incremental drawLog preserves it when a second turn streams & completes
  await page.evaluate((runId) => {
    const el = document.querySelector(`#chat-log article.turn[data-run-anchor="${runId}"]`);
    if (!el) throw new Error("missing first turn");
    window.__firstTurnEl = el;
  }, firstRun.id);

  await page.locator("#message-text").fill("Second turn");
  await page.locator("#send-message").click();
  await page.locator("#chat-log .turn").nth(1).locator(".message-text.markdown").filter({ hasText: "Completed second turn." }).waitFor();
  await page.waitForTimeout(100);

  const firstTurnPreserved = await page.evaluate((runId) => {
    const current = document.querySelector(`#chat-log article.turn[data-run-anchor="${runId}"]`);
    return current !== null && current === window.__firstTurnEl;
  }, firstRun.id);
  assert.equal(firstTurnPreserved, true, "expected existing unchanged .turn DOM node to be preserved across new turn updates");

  // Tag sidebar nav button and verify thread switch updates aria-current in place without rebuilding #nav-items
  await page.evaluate((botId) => {
    const btn = document.querySelector(`#nav-items [data-cmd="select"][data-id="${botId}"]`);
    if (!btn) throw new Error("missing nav button");
    window.__alphaNavBtn = btn;
  }, botA.id);

  await page.locator("#nav-items button", { hasText: "Beta" }).first().click();
  await page.getByRole("heading", { name: "Beta", exact: true, level: 1 }).waitFor();

  const navState = await page.evaluate(({ aId, bId }) => {
    const aBtn = document.querySelector(`#nav-items [data-cmd="select"][data-id="${aId}"]`);
    const bBtn = document.querySelector(`#nav-items [data-cmd="select"][data-id="${bId}"]`);
    return {
      sameNode: aBtn === window.__alphaNavBtn,
      aCurrent: aBtn?.getAttribute("aria-current"),
      bCurrent: bBtn?.getAttribute("aria-current"),
    };
  }, { aId: botA.id, bId: botB.id });
  assert.equal(navState.sameNode, true, "expected #nav-items button DOM node to be preserved across thread switch");
  assert.equal(navState.aCurrent, "false");
  assert.equal(navState.bCurrent, "page");

  // Opening Bot settings loads settings.js on demand and opens the dialog cleanly
  await page.locator('button[data-cmd="bot-settings"]').first().click();
  await page.locator("#sheet[open]").waitFor();
  assert.equal(loadedJs.has("/settings.js"), true, "expected /settings.js to load on demand when opening Bot settings");
});

test("group chat incrementally patches .room-turn nodes, highlights new mentions, and caches completed group artifacts & inspector data", { timeout: 45_000 }, async (t) => {
  const finish = Promise.withResolvers();
  const report = "**报告** @Beta " + "证据".repeat(6100);
  const token = "perf-r3-token";
  const accessKey = "perf-r3-key";
  const store = new Store(":memory:");

  const base = createApi({
    store,
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    logger: false,
    runtime: {
      async execute(request, target) {
        if (request.input.includes("Second group")) {
          target.onOutput(report);
          await finish.promise;
          return { protocol: 1, runId: request.runId, output: "Done coordinating with @Beta." };
        }
        return { protocol: 1, runId: request.runId, output: "Initial group reply for @Beta." };
      },
    },
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ port: 0, host: "127.0.0.1" });
  const sdk = new HyperbotClient(baseUrl, token);
  const botA = await sdk.createBot("Alpha", "Be helpful.");
  const botB = await sdk.createBot("Beta", "Be helpful.");
  const group = await sdk.createGroup("Group R3");
  await sdk.addGroupMember(group.id, "bot", botA.id);
  await sdk.addGroupMember(group.id, "bot", botB.id);
  const seeded = await sdk.postGroupMessage(group.id, { input: "@Alpha First group turn", mentionedBotIds: [botA.id] }, "r3-g-1");
  const seededRunId = seeded.runs[0].id;
  while (!["succeeded", "failed"].includes((await sdk.getRun(seededRunId)).state)) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, locale: "en-US" });
  page.setDefaultTimeout(10_000);

  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#nav-items button", { hasText: "Group R3" }).click();
  await page.locator("#chat-log article.room-turn[data-room-turn]").nth(1).waitFor();
  await page.waitForTimeout(150);

  // Tag first .room-turn DOM node and verify incremental patching preserves it across a new streamed group turn
  await page.evaluate(() => {
    const first = document.querySelector("#chat-log article.room-turn[data-room-turn]");
    if (!first) throw new Error("missing first room-turn");
    window.__firstRoomTurnEl = first;
    window.__firstRoomTurnId = first.dataset.roomTurn;
  });

  await sdk.postGroupMessage(group.id, { input: "@Alpha Second group turn", mentionedBotIds: [botA.id] }, "r3-g-2");
  try {
    const preview = page.locator("#chat-log [data-stream-output]").filter({ hasText: "报告" });
    await preview.waitFor();
    assert.equal(await preview.textContent(), report);
    assert.equal(await preview.evaluate(el => el.hasAttribute("data-plain-preview") && el.childElementCount === 0), true);
  } finally {
    finish.resolve();
  }
  await page.locator("#chat-log article.room-turn").last().locator(".message-text.markdown").filter({ hasText: "Done coordinating with @Beta." }).waitFor();
  await page.waitForTimeout(150);

  const groupCheck = await page.evaluate(() => {
    const first = document.querySelector(`#chat-log article.room-turn[data-room-turn="${window.__firstRoomTurnId}"]`);
    const last = document.querySelector("#chat-log article.room-turn:last-of-type");
    const mentionSpan = last?.querySelector(".message-text.markdown .mentioned");
    return {
      preserved: first !== null && first === window.__firstRoomTurnEl,
      mentionText: mentionSpan?.textContent ?? null,
      delivery: mentionSpan?.dataset.delivery,
    };
  });
  assert.equal(groupCheck.preserved, true, "expected unchanged .room-turn DOM node to be preserved during group streaming/updates");
  assert.equal(groupCheck.delivery, "mention");
  assert.equal(groupCheck.mentionText, "@Beta", "expected @Beta mention to be highlighted in newly added group reply");

  // Completing a handoff must not force a full redraw for every subsequent message.
  const handoff = await sdk.postGroupMessage(group.id, {
    input: "Review and pass it on", mentionedBotIds: [botA.id], handoffBotId: botB.id,
  }, "r3-handoff");
  const done = await sdk.waitForRun(handoff.runs[0].id, undefined, AbortSignal.timeout(6000));
  assert.equal(done.state, "succeeded");
  assert.ok(done.childRunId);
  const summary = page.locator(`[data-message-id="${handoff.message.id}"] .room-activity`);
  await summary.locator(":scope > summary").click();
  assert.equal(await summary.locator(".run-card:visible").count(), 2);
  const next = await sdk.postGroupMessage(group.id, {
    input: "A new topic", mentionedBotIds: [botA.id],
  }, "r3-after-handoff");
  await page.locator(`[data-message-id="${next.message.id}"] .room-activity`).waitFor();
  assert.equal(await page.evaluate(() => window.__firstRoomTurnEl.isConnected), true);
  assert.equal(await summary.locator(".run-card:visible").count(), 2);
  assert.equal(await page.locator(`[data-run-id="${done.childRunId}"]`).count(), 1);

  // Switch away to Alpha (primes inspector cache) -> Group R3 -> Alpha and verify cached group artifacts & inspector endpoints are not refetched
  await page.locator("#nav-items button", { hasText: "Alpha" }).first().click();
  await page.getByRole("heading", { name: "Alpha", exact: true, level: 1 }).waitFor();
  await page.waitForTimeout(150);

  const requests = [];
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith("/api/")) requests.push(u.pathname);
  });

  await page.locator("#nav-items button", { hasText: "Group R3" }).click();
  await page.locator("#chat-log article.room-turn").nth(3).waitFor();
  await page.waitForTimeout(150);

  await page.locator("#nav-items button", { hasText: "Alpha" }).first().click();
  await page.getByRole("heading", { name: "Alpha", exact: true, level: 1 }).waitFor();
  await page.waitForTimeout(150);

  assert.equal(requests.filter((p) => p === `/api/runs/${seededRunId}/artifacts`).length, 0,
    "expected completed group run artifacts to be served from cache on switch back");
  assert.equal(requests.filter((p) => p === `/api/bots/${botA.id}/recent-work`).length, 0,
    "expected inspector recent-work to be served from short-TTL cache on switch back");
});

test("initial load defers /shared/desktop.js, preloads critical modules, throttles sidebar snippets, and preserves #nav-items across inbox updates", { timeout: 45_000 }, async (t) => {
  const token = "perf-r4-token";
  const accessKey = "perf-r4-key";
  const store = new Store(":memory:");

  const base = createApi({
    store,
    token,
    memories: store,
    retriever: new KeywordMemories(),
    compressor: new RecentTurns(),
    logger: false,
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Ready." }; } },
  });
  t.after(() => base.close());
  const baseUrl = await base.listen({ port: 0, host: "127.0.0.1" });
  const sdk = new HyperbotClient(baseUrl, token);
  const bots = [];
  for (let i = 0; i < 10; i++) {
    bots.push(await sdk.createBot(`Sidebar Bot ${i + 1}`, "Be helpful."));
  }
  const conv0 = await sdk.createConversation(bots[0].id);
  const seedRun = await sdk.sendMessage(conv0.id, "Hello", "r4-seed-1");
  while (!["succeeded", "failed"].includes((await sdk.getRun(seedRun.id)).state)) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => chat.close());
  const website = await chat.listen({ port: 0, host: "127.0.0.1" });

  // Verify index.html preloads critical ES modules without preloading lazy modal/desktop modules
  const htmlRes = await rawGet(website + "/", { "accept-encoding": "identity" });
  const html = htmlRes.body.toString("utf8");
  assert.match(html, /<link rel="modulepreload" href="\/main\.js">/);
  assert.match(html, /<link rel="modulepreload" href="\/shared\/view\.js">/);
  assert.match(html, /<link rel="modulepreload" href="\/shared\/actions\.js">/);
  assert.doesNotMatch(html, /modulepreload[^>]*desktop\.js/);
  assert.doesNotMatch(html, /modulepreload[^>]*settings\.js/);

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, locale: "en-US" });
  page.setDefaultTimeout(10_000);

  const loadedJs = new Set();
  const initialReads = [];
  let inFlightSidebar = 0;
  let maxConcurrentSidebar = 0;
  page.on("request", (req) => {
    const p = new URL(req.url()).pathname;
    if (p.endsWith(".js")) loadedJs.add(p);
    if (p.startsWith("/api/sidebar/")) {
      inFlightSidebar++;
      if (inFlightSidebar > maxConcurrentSidebar) maxConcurrentSidebar = inFlightSidebar;
    }
  });
  page.on("requestfinished", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/sidebar/")) inFlightSidebar = Math.max(0, inFlightSidebar - 1);
  });
  page.on("requestfailed", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/sidebar/")) inFlightSidebar = Math.max(0, inFlightSidebar - 1);
  });

  await page.goto(website);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#chat-log .turn").first().waitFor();
  await page.waitForSelector("#message-text:not([disabled])");
  await page.waitForTimeout(250);

  // /shared/desktop.js must NOT be loaded on initial boot
  assert.equal(loadedJs.has("/shared/desktop.js"), false, "expected /shared/desktop.js to stay deferred on initial boot");
  // Sidebar snippet fetches must be concurrency-bounded (<= 2 in flight)
  assert.ok(maxConcurrentSidebar <= 2, `expected <= 2 concurrent /api/sidebar fetches, saw ${maxConcurrentSidebar}`);

  // Tag a sidebar nav button and verify inbox badge updates preserve #nav-items DOM nodes
  await page.evaluate(() => {
    const btn = document.querySelector('#nav-items button[data-cmd="select"]');
    if (!btn) throw new Error("missing sidebar button");
    window.__sidebarBtnEl = btn;
    window.__sidebarBtnId = btn.dataset.id;
  });

  await page.route("**/api/actions", async (route) => {
    await route.fulfill({
      status: 200,
      json: [{
        id: "r4-act-1",
        botId: bots[0].id,
        runId: seedRun.id,
        kind: "question",
        state: "pending",
        toolName: "ask_user",
        parameters: { question: "Proceed?" },
        createdAt: new Date().toISOString(),
      }],
    });
  });

  await page.locator('button[data-cmd="inbox"]').click();
  await page.locator("#sheet[open]").waitFor();
  await page.keyboard.press("Escape");

  const inboxCheck = await page.evaluate(() => {
    const btn = document.querySelector(`#nav-items button[data-cmd="select"][data-id="${window.__sidebarBtnId}"]`);
    const badge = document.querySelector('#nav-utilities button[data-cmd="inbox"] .badge')?.textContent?.trim() ?? null;
    const cachedConv = Object.keys(sessionStorage).some((k) => k.startsWith("hyperbot.chat.last-conv."));
    return { preserved: btn !== null && btn === window.__sidebarBtnEl, badge, cachedConv };
  });
  assert.equal(inboxCheck.preserved, true, "expected #nav-items DOM nodes to be preserved across inbox count updates");
  assert.equal(inboxCheck.badge, "1", "expected #nav-utilities inbox badge to update to 1");
  assert.equal(inboxCheck.cachedConv, true, "expected last conversation hint to be stored in sessionStorage");
});

test("long private previews append literal text and render Markdown on completion", { timeout: 30_000 }, async t => {
  const token = "long-stream-test", accessKey = "long-stream-key";
  const first = "**Report**\n\n" + "evidence ".repeat(1400) + "\n<em>literal</em>";
  const next = "\n\n**Conclusion**";
  const append = Promise.withResolvers(), finish = Promise.withResolvers();
  const store = new Store(":memory:");
  const base = createApi({
    store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(), logger: false,
    runtime: {
      async execute({ runId }, target) {
        target.onOutput(first);
        await append.promise;
        target.onOutput(next);
        await finish.promise;
        return { protocol: 1, runId, output: first + next };
      },
    },
  });
  const baseUrl = await base.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => base.close());
  const sdk = new HyperbotClient(baseUrl, token);
  const bot = await sdk.createBot("Writer", "Write reports.");
  await sdk.createConversation(bot.id);
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  try {
    await page.goto(website);
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.locator("#message-text").fill("Write a report");
    await page.locator("#send-message").click();
    const preview = page.locator("[data-stream-output]").filter({ hasText: "literal" });
    await preview.waitFor();
    assert.equal(await preview.evaluate(el => el.firstChild.nodeType), 3);
    // A concurrent history snapshot can remount the turn. Test one synchronous
    // renderer update on a detached copy, then check the full stream separately.
    const reuse = await preview.evaluate(async (el, suffix) => {
      const { updateStreamPreview } = await import("/markdown.js");
      const copy = el.cloneNode(true);
      const original = copy.firstChild;
      const extended = copy.textContent + suffix;
      updateStreamPreview(copy, extended);
      const appended = copy.firstChild === original && copy.childNodes.length === 1 && copy.textContent === extended;
      const replacement = "replacement <em>text</em>".repeat(600);
      updateStreamPreview(copy, replacement);
      const replaced = copy.textContent === replacement && !copy.querySelector("em");
      updateStreamPreview(copy, "**short**");
      return { appended, replaced, short: !copy.hasAttribute("data-plain-preview") && !!copy.querySelector("strong") };
    }, next);
    assert.deepEqual(reuse, { appended: true, replaced: true, short: true });
    append.resolve();
    await preview.filter({ hasText: "Conclusion" }).waitFor();
    assert.equal(await preview.evaluate(el => el.childNodes.length), 1);
    assert.equal(await preview.textContent(), first + next);
    finish.resolve();
    const final = page.locator(".line.answer .message-text.markdown:not([data-stream-output])");
    await final.locator("strong").filter({ hasText: "Conclusion" }).waitFor();
    assert.equal(await final.locator("em").count(), 0);
    assert.deepEqual(await final.locator("strong").allTextContents(), ["Report", "Conclusion"]);
  } finally {
    append.resolve();
    finish.resolve();
  }
});

test("long history keeps its height while scrolling and streaming respects a small scroll up", { timeout: 45_000 }, async t => {
  const token = "scroll-fixture-token", accessKey = "scroll-fixture-key";
  const append = Promise.withResolvers(), finish = Promise.withResolvers();
  const first = "Reading this response. ".repeat(110);
  const next = "\n\nMore results. ".repeat(12);
  const store = new Store(":memory:");
  const base = createApi({
    store, token, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(), logger: false,
    runtime: {
      async execute({ runId, input }, target) {
        if (input === "Continue") {
          target.onOutput(first);
          await append.promise;
          target.onOutput(next);
          await finish.promise;
          return { protocol: 1, runId, output: first + next };
        }
        return { protocol: 1, runId, output: "A paragraph of history. ".repeat(120) };
      },
    },
  });
  const baseUrl = await base.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => base.close());
  const sdk = new HyperbotClient(baseUrl, token);
  const bot = await sdk.createBot("Reader", "Answer.");
  const chatId = (await sdk.createConversation(bot.id)).id;
  for (let i = 0; i < 18; i++) {
    const run = await sdk.sendMessage(chatId, "Long question " + i, "scroll-seed-" + i);
    assert.equal((await sdk.waitForRun(run.id)).state, "succeeded");
  }
  const chat = createChatApp({ baseUrl, credential: token, accessKey });
  const website = await chat.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  page.setDefaultTimeout(8000);
  try {
    await page.goto(website);
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue" }).click();
    const log = page.locator("#chat-log");
    await log.locator("article.turn").nth(17).waitFor();
    await page.evaluate(() => document.fonts.ready);
    const measureHeights = () => log.evaluate(async node => {
      const sizes = [];
      for (const fraction of [1, 0.6, 0.2, 0, 1]) {
        node.scrollTop = node.scrollHeight * fraction;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        sizes.push(node.scrollHeight);
      }
      return sizes;
    });
    const heights = await measureHeights();
    await page.setViewportSize({ width: 390, height: 800 });
    const mobile = await measureHeights();
    assert.ok(Math.max(...mobile) - Math.min(...mobile) <= 2, JSON.stringify(mobile));
    await page.setViewportSize({ width: 1100, height: 760 });
    await page.locator("#message-text").fill("Continue");
    await page.locator("#send-message").click();
    const preview = log.locator("[data-stream-output]").filter({ hasText: "Reading this response" });
    await preview.waitFor();
    const gap = () => log.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
    assert.ok(await gap() <= 2);
    const before = await log.evaluate(node => { node.scrollTop -= 48; return node.scrollTop; });
    append.resolve();
    await preview.filter({ hasText: "More results" }).waitFor();
    const drift = await log.evaluate(node => node.scrollTop) - before;
    assert.ok(Math.abs(drift) <= 2, JSON.stringify({ heights, drift }));
    assert.ok(Math.max(...heights) - Math.min(...heights) <= 2, JSON.stringify(heights));
    await page.locator("#jump-to-bottom").click();
    await page.waitForFunction(() => {
      const log = document.querySelector("#chat-log");
      return log.scrollHeight - log.clientHeight - log.scrollTop <= 2;
    });
    finish.resolve();
    await log.locator(".markdown").filter({ hasText: "More results" }).waitFor();
    assert.ok(await gap() <= 2);
  } finally {
    append.resolve();
    finish.resolve();
  }
});
