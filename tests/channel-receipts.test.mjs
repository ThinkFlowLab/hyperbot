import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Link } from "../packages/channel-telegram/dist/receipts.js";
import { testDirectory } from "./support/process.mjs";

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
