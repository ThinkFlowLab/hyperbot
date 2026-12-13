import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { startFakeModel, modelReply } from "../../../tests/support/openai.mjs";
import { testDirectory, spawnApi, spawnWorker, stop } from "../../../tests/support/process.mjs";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { createChatApp } from "../dist/server.js";

test("group routing is visible in Chat and idempotent through SDK replay and restart", { timeout: 55_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-group-routing-");
  const extension = join(folder, "routing.mjs");
  const router = pathToFileURL(resolve("packages/group-routing/dist/index.js")).href;
  await writeFile(extension, `
    import { groupRoutingPlugin } from ${JSON.stringify(router)};
    export default { apiVersion: 1, id: "fixture-routing", version: "1", plugins: [groupRoutingPlugin({
      select(text, members) {
        if (text === "For the record") return { kind: "quiet" };
        if (text === "Both opinions") return { kind: "multiple", bots: members.map(({ id }) => id) };
        if (text === "Prepare the coordination") return { kind: "coordinator", bot: members[1].id };
      },
    })] };
  `);
  const model = await startFakeModel(t, (body, res) => {
    const participation = body.messages.some(({ content }) => typeof content === "string"
      && content.includes('"decision":"ignore|respond|intervene"'));
    modelReply(res, body, { role: "assistant", content: participation
      ? '{"decision":"respond","effort":"quick","reason":"fixture"}' : "I received the group request." },
    { id: randomUUID(), model: "routing-fixture" });
  });
  const apiToken = randomUUID();
  const workerToken = randomUUID();
  const accessKey = randomUUID();
  const worker = await spawnWorker(t, workerToken, { name: "routing-fixture", url: model.url, key: "local-fixture" });
  const profile = await writeProfile(folder, [extension]);
  const openHost = () => spawnApi(t, worker, { api: apiToken, worker: workerToken }, join(folder, "state.sqlite"), { HYPERBOT_PROFILE: profile });
  const host = await openHost();
  const client = new HyperbotClient(host.address, apiToken);
  const group = await client.createGroup("Routing test");
  const first = await client.createBot("Scout", "Participate in the group.");
  const second = await client.createBot("Reviewer", "Participate in the group.");
  await client.addGroupMember(group.id, "bot", first.id);
  await client.addGroupMember(group.id, "bot", second.id);
  const chat = createChatApp({ baseUrl: host.address, credential: apiToken, accessKey });
  t.after(() => chat.close());
  const address = await chat.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const recording = await recordedContext(browser, "group-routing");
  const page = await recording.context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(`${address}/#group/${group.id}`);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  async function send(text) {
    await page.getByRole("textbox", { name: "Message" }).fill(text);
    await page.getByRole("button", { name: /^Send/ }).click();
  }
  await send("For the record");
  await page.getByText("No Bot assigned", { exact: true }).waitFor();
  await send("Prepare the coordination");
  await page.getByText("Coordinator · Reviewer", { exact: true }).waitFor();
  const coordination = (await client.groupChat(group.id)).runs.find(({ run }) => run.botId === second.id)?.run;
  assert(coordination, "The selected coordinator has a run");
  const completed = await client.waitForRun(coordination.id, undefined, AbortSignal.timeout(10_000));
  if (completed.state !== "succeeded") {
    const db = new DatabaseSync(join(folder, "state.sqlite"), { readOnly: true });
    try {
      assert.fail(JSON.stringify({ completed, worker: worker.diagnostics(),
        native: db.prepare("SELECT type, json_extract(proposal, '$.payload.reason') AS reason, json_extract(proposal, '$.payload.detail') AS detail FROM agent_events WHERE run_id = ? ORDER BY rowid").all(completed.id) }));
    } finally { db.close(); }
  }
  assert.equal(completed.output, "I received the group request.");
  await page.getByText("I received the group request.", { exact: true }).waitFor();
  const explicit = await client.postGroupMessage(group.id, { input: "For the record", mentionedBotIds: [first.id] }, randomUUID());
  assert.equal(explicit.message.routing, undefined);
  assert.deepEqual(explicit.runs.map(({ botId }) => botId), [first.id]);
  const key = randomUUID();
  const payload = { input: "Both opinions" };
  const dispatch = await client.postGroupMessage(group.id, payload, key);
  assert.deepEqual(dispatch.message.routing, { kind: "multiple", botIds: [first.id, second.id] });
  const signal = AbortSignal.timeout(12_000);
  await Promise.all([...explicit.runs, ...dispatch.runs].map(({ id }) => client.waitForRun(id, undefined, signal)));
  await recording.close();
  await stop(host.child);
  const restarted = await openHost();
  const reopened = new HyperbotClient(restarted.address, apiToken);
  assert.deepEqual(await reopened.postGroupMessage(group.id, payload, key).then(({ message, runs }) => ({
    message, ids: runs.map(({ id }) => id),
  })), { message: dispatch.message, ids: dispatch.runs.map(({ id }) => id) });
  const history = await reopened.listGroupMessages(group.id);
  assert.deepEqual(history.find(({ routing }) => routing?.kind === "quiet").routing, { kind: "quiet", botIds: [] });
});
