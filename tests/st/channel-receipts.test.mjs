import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Link } from "../../packages/channel-telegram/dist/receipts.js";
import { testDirectory } from "../support/process.mjs";

test("receipts survive restart, retry only failed parts and revoke both directions", async t => {
  const file = (await testDirectory(t, "channel-")) + "/links.sqlite";
  const update = { id: "1", peer: "42", text: "private-message" };
  let runs = 0, downloads = 0, blocked = true;
  const deliveries = [];
  const pair = { id: "link", botId: "bot", conversationId: "chat", userId: "owner", peer: "42",
    receive: true, sendAsUser: false, client: {
      currentUser: async () => ({ id: "owner" }),
      createRun: async () => ({ id: String(++runs) }),
      getRun: async id => ({ id, botId: "bot", conversationId: "chat", state: "succeeded", output: "private-reply" }),
      listArtifacts: async runId => [{ runId, id: "file", name: "test.txt", published: false },
        { runId, id: "other", groupId: "room" }, { runId: null, id: "input" }],
      downloadArtifact: async () => { downloads++; return new Response("private-data"); },
    } };
  const publish = async part => {
    if (part.file && blocked) throw Error("offline");
    deliveries.push(part.text ?? await part.file.text());
  };
  assert.throws(() => new Link(file, { ...pair, sendAsUser: true }, publish));
  let link = new Link(file, { ...pair, receive: false }, publish);
  assert.equal(await link.accept(update), "rejected");
  link.close();
  link = new Link(file, pair, publish);
  assert.equal(await link.accept({ ...update, peer: "43" }), "rejected");
  assert.equal(await link.accept(update), "accepted");
  await assert.rejects(link.flush(), /offline/);
  link.close();
  blocked = false;
  link = new Link(file, pair, publish);
  assert.equal(await link.accept(update), "duplicate");
  await link.flush();
  await link.flush();
  assert.equal(runs, 1);
  assert.equal(downloads, 2);
  assert.deepEqual(deliveries, ["private-reply", "private-data"]);
  await link.accept({ ...update, id: "2" });
  link.revoke("link");
  link.close();
  link = new Link(file, pair, publish);
  assert.equal(await link.accept({ ...update, id: "3" }), "rejected");
  await link.flush();
  link.close();
  assert.equal(runs, 2);
  assert.equal(deliveries.length, 2);
  assert.doesNotMatch((await readFile(file)).toString(), /private-message|private-reply|private-data/);
});

test("an inaccessible run does not block prompts or offer incomplete approvals", async () => {
  const sent = [];
  const client = {
    currentUser: async () => ({ id: "owner" }),
    createRun: async (_, id) => ({ id }),
    getRun: async id => {
      if (id === "old") throw Error("offline");
      return { id, botId: "bot", conversationId: "chat", state: "waiting_user" };
    },
    listActions: async runId => ["request_connector", "request_gmail_search", "write"].map((toolName, i) => ({
      id: String(i), kind: "approval", status: "pending", runId, toolName, parameters: { message: "x".repeat(i * 2000) } })),
  };
  const link = new Link(":memory:", { id: "id", botId: "bot", userId: "owner", conversationId: "chat",
    peer: "42", receive: true, client }, async body => sent.push(body));
  for (const id of ["old", "new"]) await link.accept({ peer: "42", id, text: id });
  await assert.rejects(link.flush(), /offline/);
  assert.equal(sent.length, 3);
  assert(sent.every(part => !part.approve && part.text.includes("Hyperbot")));
  link.close();
});

test("revoking a pairing aborts SDK requests without launching queued work", async () => {
  const { HyperbotClient } = await import("../../packages/sdk/dist/index.js");
  for (const stage of ["me", "messages", "run", "actions", "artifacts", "download"]) {
    const entered = Promise.withResolvers();
    let requests = 0;
    const client = new HyperbotClient("https://fixture.invalid", "token", { fetch: async (url, { signal }) => {
      requests++;
      const op = url.pathname.split("/").at(-1);
      if (op === stage) {
        entered.resolve(signal);
        if (!signal) throw Error("missing signal");
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      if (op === "me") return Response.json({ id: "owner" });
      if (op === "run" && stage === "actions") return Response.json({ id: "run", botId: "bot", conversationId: "chat", state: "waiting_user" });
      if (op === "messages") return Response.json({ message: { id: "m1", text: "task" }, runs: [{ id: "run", botId: "bot", conversationId: "chat", state: "queued" }] });
      if (op === "artifacts") return Response.json([{ runId: "run", id: "file", name: "test.txt" }]);
      return Response.json({ id: "run", botId: "bot", conversationId: "chat", state: "succeeded", output: "ok" });
    } });
    const link = new Link(":memory:", { id: "id", botId: "bot", userId: "owner", conversationId: "chat",
      peer: "42", receive: true, client }, async delivery => assert(!delivery.file));
    const update = { id: "id", peer: "42", text: "task" };
    const pending = link.accept(update).then(() => link.accept({ ...update, id: "queued" })).then(() => link.flush());
    const signal = await Promise.race([entered.promise, pending]);
    const before = requests;
    link.revoke("id");
    assert(signal?.aborted);
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(await link.accept(update), "rejected");
    assert.equal(requests, before, stage);
    link.close();
  }
});

test("coalesces intermediate progress updates across restart and suppresses progress once terminal", async t => {
  const file = (await testDirectory(t, "channel-progress-")) + "/links.sqlite";
  const deliveries = [];
  let state = "running";
  let output = null;
  let outputPreview = "Checking the primary dataset first.";
  let progressUpdates = [
    { sequence: 1, kind: "result", text: "Fetched 3 sources", at: "2027-01-01T00:01:00.000Z" },
    { sequence: 2, kind: "decision", text: "Using primary dataset", at: "2027-01-01T00:02:00.000Z" },
  ];
  const pair = {
    id: "link", botId: "bot", conversationId: "chat", userId: "owner", peer: "42",
    receive: true, sendAsUser: false,
    client: {
      currentUser: async () => ({ id: "owner" }),
      createRun: async () => ({ id: "run-p1" }),
      getRun: async id => ({ id, botId: "bot", conversationId: "chat", state, output, outputPreview, progressUpdates }),
      listArtifacts: async () => [],
    },
  };
  const publish = async part => { deliveries.push(part.text); };

  let link = new Link(file, pair, publish);
  assert.equal(await link.accept({ id: "u1", peer: "42", text: "long-task" }), "accepted");
  await link.flush();
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0], "Checking the primary dataset first.");
  assert.match(deliveries[1], /• Fetched 3 sources/);
  assert.match(deliveries[1], /• Using primary dataset/);
  assert.doesNotMatch(deliveries[1], /\[Result\]|\[Decision\]/);

  // Restart Link: opening and already-sent sequences are not duplicated
  link.close();
  link = new Link(file, pair, publish);
  await link.flush();
  assert.equal(deliveries.length, 2);

  // New milestone while still running delivers only delta
  progressUpdates = [
    ...progressUpdates,
    { sequence: 3, kind: "checkin", text: "Still working (5m elapsed) — Working.", at: "2027-01-01T00:07:00.000Z" },
  ];
  await link.flush();
  assert.equal(deliveries.length, 3);
  assert.match(deliveries[2], /• Still working/);
  assert.doesNotMatch(deliveries[2], /\[Check-in\]/);
  assert.doesNotMatch(deliveries[2], /Fetched 3 sources/);

  // Once terminal, unsent progress is skipped and only final answer is delivered
  progressUpdates = [
    ...progressUpdates,
    { sequence: 4, kind: "result", text: "Late unsent milestone", at: "2027-01-01T00:08:00.000Z" },
  ];
  state = "succeeded";
  output = "final-answer";
  outputPreview = null;
  await link.flush();
  await link.flush();
  assert.equal(deliveries.length, 4);
  assert.equal(deliveries[3], "final-answer");
  assert.doesNotMatch((await readFile(file)).toString(), /Fetched 3 sources|final-answer/);
  link.close();
});

test("Telegram steers active runs by default, delivers instant status/cancel replies, and resolves inline option buttons", async () => {
  const deliveries = [];
  const resolved = [];
  const dispatches = [];
  const actions = [{
    id: "act-1", kind: "clarification", status: "pending", runId: "run-1", toolName: "ask_user",
    parameters: { question: "Pick a format?", options: ["Markdown", "Plain text"], allowOther: true },
  }];
  const client = {
    currentUser: async () => ({ id: "owner" }),
    postMessage: async (_chatId, body) => {
      dispatches.push(body);
      if (body.input === "status") {
        return { message: { id: "m-status", text: "status" }, runs: [], reply: { id: "r-status", text: "Still working on this." } };
      }
      if (body.input === "steer note") {
        return { message: { id: "m-steer", text: "steer note" }, runs: [], steering: { id: "st-1", runId: "run-1", status: "pending" } };
      }
      return { message: { id: "m-1", text: body.input }, runs: [{ id: "run-1", botId: "bot", conversationId: "chat", state: "waiting_user" }] };
    },
    getRun: async id => ({ id, botId: "bot", conversationId: "chat", state: "waiting_user", attempt: 0 }),
    listActions: async () => actions,
    resolveAction: async (actionId, resolution) => { resolved.push({ actionId, resolution }); },
  };
  const link = new Link(":memory:", {
    id: "link", botId: "bot", userId: "owner", conversationId: "chat", peer: "42", receive: true, client,
  }, async body => { deliveries.push(body); });

  assert.equal(await link.accept({ id: "1", peer: "42", text: "start work" }), "accepted");
  assert.equal(dispatches[0].steerIfActive, true);
  assert.equal(await link.accept({ id: "2", peer: "42", text: "status" }), "accepted");
  assert.equal(deliveries.at(-1).text, "Still working on this.");
  assert.equal(await link.accept({ id: "3", peer: "42", text: "steer note" }), "accepted");

  await link.flush();
  const choiceDelivery = deliveries.find(d => d.choices);
  assert(choiceDelivery, "Expected inline choice buttons delivery");
  assert.deepEqual(choiceDelivery.choices.options, ["Markdown", "Plain text"]);
  assert.equal(
    await link.accept({ id: "4", peer: "42", decision: "choose", token: choiceDelivery.choices.token, choice: 1 }),
    "accepted",
  );
  assert.deepEqual(resolved, [{ actionId: "act-1", resolution: { decision: "answer", text: "Plain text", expectedAttempt: 0 } }]);
  link.close();
});
