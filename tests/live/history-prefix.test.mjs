import { mkdir, writeFile } from "node:fs/promises";
import { historyOf, historyPrefix } from "../support/bot-call.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { deepSeekSettings, forwardDeepSeek } from "../support/live-dependencies.mjs";
import { serveFixture, startModelStream } from "../support/openai.mjs";
import { historyDelivery, prefixUsage, warmCacheRates } from "../support/prefix-usage.mjs";
import { spawnApi, spawnWorker, testDirectory } from "../support/process.mjs";

test("compare three-turn private history layouts in both orders", { timeout: 360_000 }, async t => {
  const live = process.env.HYPERBOT_LIVE_HISTORY_PREFIX === "1";
  let fixtureTurn;
  const provider = live ? deepSeekSettings() : {
    model: "deepseek-flash", key: randomUUID(),
    url: new URL(await serveFixture(t, async (request, response) => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      if (!body.stream || body.max_tokens !== 2048 || body.thinking?.type !== "disabled") {
        return response.writeHead(400).end();
      }
      const stream = startModelStream(response, { id: randomUUID(), model: body.model });
      // Built-in session tools are advertised even on a Bot with no optional tools.
      if (calls === 6 && body.tool_choice !== "none" && body.tools?.length) {
        stream.write({ tool_calls: [{ index: 0, id: "history-read", type: "function",
          function: { name: "search_session_history", arguments: '{"query":"row 119"}' } }] });
        return stream.finish("tool_calls", { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 });
      }
      stream.write({ content: fixtureTurn.expected });
      stream.finish("stop", { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105,
        prompt_tokens_details: { cached_tokens: fixtureTurn.split ? 80 : 20 } });
    })),
  };
  const name = provider.model;
  const key = randomUUID();
  let pending;
  let calls = 0;
  let relay;
  const origin = await serveFixture(t, async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end();
    if (!pending || request.headers.authorization !== "Bearer " + key || calls >= 12) {
      relay = request.headers.authorization !== "Bearer " + key ? "auth" : calls >= 12 ? "limit" : "extra-request";
      return response.writeHead(403).end();
    }
    // This experiment accepts exactly one measured request per turn.
    // Preserve a rejection instead of masking it with a local 403 on retry.
    response.setHeader("x-should-retry", "false");
    const turn = pending;
    pending = undefined;
    calls++;
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      const split = body.messages.some(m => m.role === "user" && m.content?.startsWith("Historical background only:\n"));
      assert.equal(split, turn.followup, "Production must send the default history prefix");
      if (split && !turn.split) {
        // Only the test relay reconstructs the historical control layout.
        const history = historyOf(body.messages);
        const prefix = historyPrefix(body.messages);
        body.messages.splice(body.messages.indexOf(prefix[0]), prefix.length);
        const current = body.messages.at(-1);
        const { current_request, bot_notes } = JSON.parse(current.content);
        current.content = JSON.stringify({ current_request, ...history, bot_notes });
      }
      const messages = JSON.stringify(body.messages);
      assert(messages.includes(turn.marker) && messages.includes(turn.expected));
      if (!live) fixtureTurn = turn;
      // Some gateways charge hidden reasoning to the same completion budget.
      // Keep both layouts identical and still require an exact visible answer.
      // Keep declarations in the measured prefix. The comparison allows one
      // answer per turn and cannot submit the result of a tool call.
      if (body.tools?.length) body.tool_choice = "none";
      body.max_tokens = 2048;
      body.thinking = { type: "disabled" };
      response.once("finish", () => {
        if (response.statusCode === 403 && !relay) relay = "upstream";
      });
      await forwardDeepSeek(provider, request, response, JSON.stringify(body), body);
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });

  const clients = [];
  for (const enabled of [0, 1]) {
    const folder = await testDirectory(t, "hyperbot-history-");
    const tokens = { api: randomUUID(), worker: randomUUID() };
    const quiet = { includeDiagnostics: false };
    const worker = await spawnWorker(t, tokens.worker, { name, url: origin + "/v1", key },
      { DEEPSEEK_API_KEY: "" }, undefined, quiet);
    const api = await spawnApi(t, worker, tokens, join(folder, "test.sqlite"),
      { DEEPSEEK_API_KEY: "", HYPERBOT_MODEL_KEY: "" }, quiet);
    clients.push(new HyperbotClient(api.address, tokens.api));
  }

  const rows = [];
  for (const pair of [0, 1]) {
    for (const enabled of [pair, 1 - pair]) {
      const marker = randomBytes(8).toString("hex");
      const codes = Array.from({ length: 150 }, () => randomBytes(4).toString("hex"));
      const table = codes.map((code, i) => "Row " + i + " = " + code).join("\n");
      const tasks = [
        ["Table " + marker + "\n" + table + "\nReply only with READY to acknowledge the table.", "READY"],
        ["Return just the code at row 27 of the table.", codes[27]],
        ["Return just the code at row 119 of the table.", codes[119]],
      ];
      const client = clients[enabled];
      const bot = await client.createBot("Clerk", "Answer from this chat. Return only the requested value.",
        { enabledTools: [] });
      const chat = await client.createConversation(bot.id);
      const turns = [];
      for (const [input, expected] of tasks) {
        if (live && turns.length === 2) await sleep(5000);
        relay = undefined;
        pending = { marker, expected, followup: turns.length > 0, split: Boolean(enabled && turns.length) };
        const run = await client.sendMessage(chat.id, input, randomUUID());
        const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(40_000));
        const stage = historyDelivery(result, pair, enabled, turns.length + 1, calls, relay);
        assert.equal(result.state, "succeeded", "History comparison stopped before delivery: " + stage);
        assert(result.output?.trim() === expected, "History comparison answer mismatch: " + stage);
        turns.push((await client.runUsage(run.id)).totals);
      }
      const usage = prefixUsage(turns);
      if (!live) assert.equal(usage.final.cached, enabled ? 80 : 20);
      const { cache } = await client.usage({ conversationId: chat.id });
      assert.equal(cache.measuredCalls, 3);
      assert.equal(cache.cachedInputTokens, usage.full.cached);
      rows.push({ pair, enabled, ...usage });
    }
  }
  assert.equal(calls, 12);
  const rates = warmCacheRates(rows);
  t.diagnostic(JSON.stringify({ live, model: name, calls, rows, rates }));
  assert.ok(rates.retained, "Expected warmed cache hits and at least 95% of the inline history hit rate");
  if (live && process.env.GITHUB_ACTIONS === "true") {
    const { GITHUB_SHA: sha, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_REPOSITORY: repo } = process.env;
    await mkdir("test-results/performance", { recursive: true });
    const samples = rows.map(({pair, enabled, final}) => ({pair, enabled, input:final.input, cached:final.cached}));
    await writeFile("test-results/performance/history-prefix.json",
      JSON.stringify({ sha, run, attempt, repo, calls, samples }));
  }
});
