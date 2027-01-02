import { rotate, sampling } from "./rotation.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { launchStack, testDirectory } from "../support/process.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
function verified(path, digest) {
  const bytes = readFileSync(path);
  if (hash(bytes) !== digest) throw new Error("Benchmark input digest mismatch");
  return bytes.toString();
}
const categories = ["single-session-user", "single-session-assistant", "single-session-preference",
  "knowledge-update", "multi-session", "temporal-reasoning", "abstain"];
const category = q => q.question_id.endsWith("_abs") ? "abstain" : q.question_type;
const perGroup = sampling ? 24 : 12;
export function select(data, full) {
  return categories.flatMap(name => {
    const group = data.filter(q => category(q) === name)
    .map(q => [hash("HB-v1:" + q.question_id), q]).sort(([a],[b]) => a.localeCompare(b))
    .map(([,q]) => q);
    return full ? group : sampling ? rotate(group, perGroup, 4) : group.slice(0, perGroup);
  });
}

// Model only the stored history. No answers, evidence labels or benchmark IDs enter the store.
export function seed(store, q) {
  const bot = store.createBot("Guide", "Assist.");
  const message = store.db.prepare("INSERT INTO messages(id,conversation_id,author_kind,author_id,author_name,text,mentions,at) VALUES (?,?,'user',?,'Owner',?,'[]',?)");
  // Match a published private turn. Agent history indexes the visible reply,
  // not internal run output that may never have reached the conversation.
  const reply = store.db.prepare("INSERT INTO messages(id,conversation_id,author_kind,author_id,author_name,text,mentions,at,run_id) VALUES (?,?,'bot',?,'Guide',?,'[]',?,?)");
  const run = store.db.prepare("INSERT INTO runs(id,bot_id,conversation_id,input,state,output,request_key,origin_message_id) VALUES (?,?,?,?,'succeeded',?,?,?)");
  for (const [j, session] of q.haystack_sessions.entries()) {
    const chat = store.createConversation(bot.id, localAdmin.userId);
    const date = q.haystack_dates[j];
    const at = new Date(date.slice(0,10).replaceAll("/", "-") + "T" + date.slice(-5) + ":00Z").toISOString();
    // Commit the messages, FTS entries and runs together once per imported session.
    store.db.transaction(() => {
      for (let i = 0; i < session.length;) {
        const start = i;
        const input = session[i]?.role === "user" ? session[i++].content : "";
        const output = session[i]?.role === "assistant" ? session[i++].content : "";
        if (i === start) throw new Error("Unexpected transcript role");
        const id = randomUUID();
        message.run(id, chat.id, localAdmin.userId, input, at);
        run.run(id, bot.id, chat.id, input, output, id, id);
        if (output) reply.run(randomUUID(), chat.id, bot.id, output, at, id);
      }
    });
  }
  return bot.id;
}

export function prompt(templates, q, reply) {
  const idx = ["temporal-reasoning", "knowledge-update", "single-session-preference", "abstain"].indexOf(category(q)) + 1;
  const args = [q.question, String(q.answer), reply];
  return templates[idx].replace(/\{\}/g, () => args.shift());
}

const failureCodes = new Set([
  "model_http_5xx", "model_timeout", "model_transport", "model_context_overflow",
  "output_truncated", "model_unavailable", "model_budget_exceeded",
  "continuation_unavailable", "memory_context_unavailable", "input_artifact_context_unavailable",
  "tool_outcome_unknown", "steering_unavailable", "run_hooks_changed", "worker_unavailable", "host_restarted",
]);

export function runFailure(result) {
  if (result?.state === "cancelled") return "cancelled";
  if (result?.state === "failed" && result.error === "execution_failed" && !result.lastModelFailure) {
    return "execution_failed";
  }
  if (result?.state === "succeeded") return result.output?.trim() ? undefined : "empty";
  if (result?.state === "interrupted" && ["worker_timeout", "worker_disconnected"].includes(result.error)) {
    return result.error;
  }
  if (result?.state === "failed" && result.error === "agent_context_unfit") {
    return result.error;
  }
  // Use only the owner-visible category for the last primary call of this attempt.
  // A failed tool-free final call can surface as an iteration limit.
  const limited = result?.state === "failed" && result.error === "agent_iteration_limit";
  const code = limited || (result?.state === "failed" && result.error === "execution_failed")
    ? result.lastModelFailure : result?.error;
  return failureCodes.has(code) || (typeof code === "string" && /^model_http_[45][0-9]{2}$/.test(code))
    ? code : limited ? "agent_iteration_limit" : "failed";
}

function judgeBackoff(headers, attempt) {
  if (headers.get("x-should-retry")?.toLowerCase() === "false") return;
  const ms = headers.get("retry-after-ms");
  const seconds = headers.get("retry-after");
  const hint = ms ?? seconds;
  if (hint === null) return 5000 * 3 ** attempt;
  if (!/^\d+(?:\.\d+)?$/.test(hint)) return;
  const wait = Math.ceil(Number(hint) * (ms === null ? 1000 : 1));
  if (wait <= 20_000) return wait;
}

// Keep the four independent Bot runs, but let only one grade use the endpoint
// at a time. Hold the slot through backoff so other workers cannot pile on.
export function createGrader(model, retries) {
  let tail = Promise.resolve();
  return content => {
    const verdict = tail.then(() => judge(model, content, retries));
    tail = verdict.then(() => {}, () => {});
    return verdict;
  };
}

export async function judge(model, content, retries = {}) {
  const deadline = AbortSignal.timeout(90_000);
  const request = {
    method: "POST", redirect: "error", signal: deadline,
    headers: { authorization: "Bearer " + model.key, "content-type": "application/json" },
    body: JSON.stringify({ model: model.name, messages: [{ role: "user", content }],
      // Gateways can count internal reasoning toward the same response budget.
      temperature: 0, max_tokens: 3072, thinking: { type: "disabled" } }),
  };
  // Only a rejected request can be retried. Never regenerate an answer or regrade a verdict.
  const url = model.url.replace(/\/$/, "") + "/chat/completions";
  let response;
  for (let attempt = 0; ; attempt++) {
    response = await fetch(url, request).catch(() => null);
    if (!response) return { error: deadline.aborted ? "timeout" : "transport" };
    if (response.ok) break;
    await response.body?.cancel().catch(() => {});
    const wait = response.status === 429 && attempt < 2 ? judgeBackoff(response.headers, attempt) : undefined;
    if (wait === undefined) return { error: "http_" + response.status };
    await delay(wait, undefined, { signal: deadline }).catch(() => {});
    if (deadline.aborted) return { error: "timeout" };
    retries.http_429 = (retries.http_429 ?? 0) + 1;
  }
  const result = await response.json().catch(() => null);
  if (deadline.aborted) return { error: "timeout" };
  const choice = result?.choices?.[0];
  if (!choice?.message) return { error: "malformed" };
  if (choice.finish_reason === "length") return { error: "truncated" };
  const text = choice.message.content;
  if (typeof text !== "string" || !/^(yes|no)\b/i.test(text.trim())) return { error: "missing_verdict" };
  return { correct: /^yes\b/i.test(text.trim()) };
}

// Timing out the SDK event stream alone does not stop the server's run.
export async function awaitMemoryRun(client, run, deadlines, signal = AbortSignal.timeout(120_000)) {
  let phase = "submitted";
  try {
    return await client.waitForRun(run.id, event => {
      if (event.type === "run.state_changed") {
        if (event.state === "queued") phase = "queued";
        if (event.state === "running") phase = "running";
      } else if (event.type === "run.output_changed") phase = "output";
    }, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    let cleanup = "unconfirmed";
    try {
      const stopped = await Promise.race([client.cancelRun(run.id, run.attempt ?? 0), delay(5000, null, { ref: false })]);
      if (stopped) cleanup = stopped.state === "cancelled" ? "cancelled" : "settled";
    } catch { /* The original timeout still counts as a run failure. */ }
    const key = phase + "_" + cleanup;
    deadlines[key] = (deadlines[key] ?? 0) + 1;
    throw signal.reason;
  }
}

export async function evaluate(t, folder, full, model, {
  profile = "application", reportPath = "long-memory.json", onResult,
} = {}) {
  const data = JSON.parse(verified(folder + "/s.json", "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442"));
  // Read only literal evaluation templates from the pinned upstream file. Never execute it.
  const source = verified(folder + "/judge.py", "ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251");
  const templates = [...source.matchAll(/^ +template = (".+")/gm)].map(([,p]) => JSON.parse(p));
  const rows = select(data, full);
  const total = full ? 500 : categories.length * perGroup;
  if (templates.length !== 5 || rows.length !== total || !model.key) throw new Error("Benchmark prerequisites failed");
  const database = (await testDirectory(t, "hb-long-memory-")) + "/benchmark.db";
  const store = new Store(database);
  const queue = [];
  try {
    for (const [index, q] of rows.entries()) queue.push({ bot: seed(store, q), q, index });
  } finally { store.close(); }
  const { client } = await launchStack(t, { model, database, profile,
    env: { server: { HYPERBOT_MAX_ACTIVE_RUNS: "4" } } });
  const judgeFailures = {}, judgeRetries = {}, runFailures = {}, deadlines = {};
  const grade = createGrader(model, judgeRetries);
  const stats = Object.fromEntries(categories.map(k => [k, { correct: 0, total: 0, runErrors: 0, judgeErrors: 0 }]));
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const { bot, q, index } = queue.shift();
      const started = Date.now();
      let status = "runErrors";
      const bucket = stats[category(q)];
      bucket.total++;
      try {
        const chat = await client.createConversation(bot);
        const text = "Use our earlier conversations to answer this question as of " + q.question_date
          + ". If the history does not provide the answer, say so. Be concise. " + q.question;
        const run = await client.sendMessage(chat.id, text, randomUUID());
        const result = await awaitMemoryRun(client, run, deadlines);
        const reason = runFailure(result);
        if (reason) {
          runFailures[reason] = (runFailures[reason] ?? 0) + 1;
          bucket.runErrors++;
          continue;
        }
        status = "judgeErrors";
        const verdict = await grade(prompt(templates, q, result.output));
        if (verdict.error) {
          bucket.judgeErrors++;
          judgeFailures[verdict.error] = (judgeFailures[verdict.error] ?? 0) + 1;
        } else {
          status = verdict.correct ? "correct" : "incorrect";
          if (verdict.correct) bucket.correct++;
        }
      } catch (error) {
        const counts = status === "runErrors" ? runFailures : judgeFailures;
        const reason = error?.name === "TimeoutError" ? "timeout" : "exception";
        counts[reason] = (counts[reason] ?? 0) + 1;
        bucket[status]++;
      } finally { onResult?.({ index, status, ms: Date.now() - started }); }
    }
  }));
  const counts = Object.values(stats);
  const correct = counts.reduce((n, b) => n + b.correct, 0);
  const pass = correct >= total * 0.70 && stats.abstain.correct >= stats.abstain.total * 0.75
    && counts.every(b => b.total && !b.runErrors && !b.judgeErrors);
  writeFileSync(reportPath, JSON.stringify({ mode: full ? "weekly" : "sample", model: model.name, total, correct, stats, runFailures, judgeFailures, judgeRetries, deadlines, pass }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    ["## LongMemEval_S · " + correct + "/" + total, "", "| Category | Correct | Total | Run errors | Judge errors |",
      "|---|---:|---:|---:|---:|", ...Object.entries(stats).map(([k,b]) => ["", k, ...Object.values(b), ""].join("|")), "",
      "Run failures " + JSON.stringify(runFailures), "Deadline cleanup " + JSON.stringify(deadlines), "", "Judge failures " + JSON.stringify(judgeFailures),
      "Judge retries " + JSON.stringify(judgeRetries), ""].join("\n"));
  return pass;
}
