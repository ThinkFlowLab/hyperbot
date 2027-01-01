import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { startFakeModel, modelReply, startModelStream } from "../support/openai.mjs";
import { testDirectory, launchStack, stop } from "../support/process.mjs";
import { steeringFixture } from "../support/steering.mjs";
import { writeProfile } from "../support/profiles.mjs";

test("PersistentAgent steers the current attempt without replaying a stale tool plan", { timeout: 55_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-steering-");
  const { allowed, excluded, database, profile } = await steeringFixture(folder, { enabledTools: ["ask_user", "save_text_artifact"] });
  const modelStarted = Promise.withResolvers();
  const respond = Promise.withResolvers();
  const vanillaStarted = Promise.withResolvers();
  const respondVanilla = Promise.withResolvers();
  const beforeDelivery = Promise.withResolvers();
  const releaseDelivery = Promise.withResolvers();
  const deliveryStarted = Promise.withResolvers();
  const releaseUnconfirmed = Promise.withResolvers();
  const calls = [];
  const model = await startFakeModel(t, async (body, response) => {
    const users = body.messages.flatMap(({ role, content }) => role === "user" && typeof content === "string" ? [content] : []);
    const has = (text) => users.some((content) => content.includes(text));
    const tool = (id, name, args) => ({ role: "assistant", content: null,
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    calls.push(body.messages);
    let message = { role: "assistant", content: "Original reply." };
    if (has("Hold the model before saving")) {
      if (has("No file. Use the revised reply.")) message.content = "Revised reply.";
      else {
        modelStarted.resolve();
        await respond.promise;
        message = tool("stale_save", "save_text_artifact", { name: "stale.txt", text: "old", format: "text" });
      }
    } else if (has("Pause for an answer")) {
      const answer = body.messages.find(({ tool_call_id }) => tool_call_id === "ask_format");
      if (!answer) message = tool("ask_format", "ask_user", { question: "Which format?" });
      else if (has("Keep the update after restart.")) message.content = "Steering persisted.";
    } else if (has("Hold through unconfirmed delivery")) {
      if (has("The provider may see this.")) {
        deliveryStarted.resolve();
        await releaseUnconfirmed.promise;
      } else {
        beforeDelivery.resolve();
        await releaseDelivery.promise;
      }
    } else if (has("Run outside the grant")) {
      vanillaStarted.resolve();
      await respondVanilla.promise;
    }
    modelReply(response, body, message, { id: randomUUID(), model: "steering-fixture" });
  });
  t.after(async () => {
    respond.resolve();
    respondVanilla.resolve();
    releaseDelivery.resolve();
    releaseUnconfirmed.resolve();
  });
  const ownerToken = "steering-ci-owner-token-local";
  const workerToken = "steering-ci-worker-token-local";
  async function launch(configuredProfile = profile) {
    return launchStack(t, {
      model: { name: "steering-fixture", url: model.url }, database, profile: configuredProfile,
      tokens: { api: ownerToken, worker: workerToken },
    });
  }
  const finished = (client, run) => client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  let { client, server, worker } = await launch();
  assert((await client.capabilities()).features.includes("run-steering"));
  assert((await client.capabilities()).features.includes("queue-only-steering"));
  const app = await client.createApplication("Secondary app", ["bots"]);
  const owner = await client.currentUser();
  const anotherApp = new HyperbotClient(server.address, await client.issueAppCredential(app.id, owner.id));
  const current = await client.createRun(allowed.id, "Hold the model before saving", randomUUID());
  await modelStarted.promise;
  const note = "No file. Use the revised reply.";
  assert.equal((await client.runSummary(current.id)).canSteer, true);
  await assert.rejects(anotherApp.steerRun(current.id, note, "other-scope", 0), { status: 404 });
  await assert.rejects(client.steerRun(current.id, note, "wrong-attempt", 1), { status: 409, code: "run_attempt_changed" });
  const receipt = await client.steerRun(current.id, note, "original", 0);
  assert.equal(receipt.status, "pending");
  assert.deepEqual(await client.steerRun(current.id, note, "original", 0), receipt);
  await assert.rejects(client.steerRun(current.id, "Different update", "original", 0), { status: 409, code: "idempotency_conflict" });
  respond.resolve();
  assert.equal((await finished(client, current)).output, "Revised reply.", worker.diagnostics());
  assert.deepEqual(await client.listArtifacts(current.id), []);
  assert.deepEqual(await client.listActions(current.id), []);
  assert(!(await Array.fromAsync(client.events(current.id))).some(({ type }) => type === "action.required"));
  const [seen] = await client.runSteering(current.id);
  assert.equal(seen.id, receipt.id);
  assert.equal(seen.status, "received");
  assert.deepEqual(await client.steerRun(current.id, note, "original", 0), seen);
  await assert.rejects(client.steerRun(current.id, note, "after-completion", 0), { status: 409, code: "steering_unavailable" });

  const other = await client.createRun(excluded.id, "Run outside the grant", randomUUID());
  await vanillaStarted.promise;
  await assert.rejects(client.steerRun(other.id, note, "bot-outside-grant", 0), { status: 409, code: "steering_unavailable" });
  respondVanilla.resolve();
  assert.equal((await finished(client, other)).output, "Original reply.");

  async function pause() {
    const run = await client.createRun(allowed.id, "Pause for an answer", randomUUID());
    const signal = AbortSignal.timeout(8_000);
    let action;
    while (!(action = (await client.listActions(run.id))[0])) await sleep(30, undefined, { signal });
    return { run, action };
  }
  const { run: waiting, action } = await pause();
  const pending = await client.steerRun(waiting.id, "Keep the update after restart.", "pending", 0);
  assert.equal(pending.status, "pending");
  assert.equal((await client.getRun(waiting.id)).state, "waiting_user");
  assert.equal((await client.listActions(waiting.id))[0].id, action.id);
  const observed = [];
  for await (const event of client.events(waiting.id, 0, AbortSignal.timeout(5_000))) {
    observed.push(event.id);
    if (event.type === "action.required" && event.actionId === action.id) break;
  }
  const cursor = observed.at(-1);
  await stop(server.child);
  await stop(worker.child);
  ({ client, server, worker } = await launch());
  assert.deepEqual(await client.runSteering(waiting.id, 0), [pending]);
  await client.resolveAction(action.id, { decision: "answer", text: "Plain text" });
  const resumed = [];
  const completed = await client.waitForRun(waiting.id, event => resumed.push(event), AbortSignal.timeout(10_000), cursor);
  assert.equal(completed.output, "Steering persisted.", worker.diagnostics());
  assert(resumed.some(event => event.type === "action.resolved" && event.actionId === action.id));
  assert(resumed.every(event => event.id > cursor && event.runId === waiting.id));
  const history = await Array.fromAsync(client.events(waiting.id), event => event.id);
  assert.deepEqual([...observed, ...resumed.map(event => event.id)], history);
  assert.equal((await client.runSteering(waiting.id))[0].status, "received");
  const after = calls.at(-1);
  assert(after.some(({ role, content }) => role === "tool" && content.includes("Plain text")));
  assert.equal(after.filter(({ role, content }) => role === "user" && content.includes(pending.id)).length, 1);

  const { run: cancelled } = await pause();
  await client.steerRun(cancelled.id, note, "cancelled", 0);
  await client.cancelRun(cancelled.id);
  assert.equal((await client.runSteering(cancelled.id))[0].status, "not_received");

  const unconfirmed = await client.createRun(allowed.id, "Hold through unconfirmed delivery", randomUUID());
  await beforeDelivery.promise;
  await client.steerRun(unconfirmed.id, "The provider may see this.", "unconfirmed", 0);
  releaseDelivery.resolve();
  await deliveryStarted.promise;
  await client.cancelRun(unconfirmed.id);
  releaseUnconfirmed.resolve();
  assert.equal((await client.runSteering(unconfirmed.id))[0].status, "unconfirmed");

  const { run: disabled } = await pause();
  await client.steerRun(disabled.id, note, "disabled", 0);
  const beforeRestart = calls.length;
  await stop(server.child);
  await stop(worker.child);
  ({ client, server, worker } = await launch(await writeProfile(folder, [], ["run-steering"])));
  assert(!(await client.capabilities()).features.includes("run-steering"));
  assert(!(await client.capabilities()).features.includes("queue-only-steering"));
  assert.deepEqual(await client.listActions(disabled.id), []);
  const interrupted = await finished(client, disabled);
  assert.deepEqual([interrupted.state, interrupted.error], ["interrupted", "steering_unavailable"]);
  assert.equal(calls.length, beforeRestart);
});

test("queue-only steering rejects late pickup and replays the original receipt", {timeout: 45000}, async t=>{
  const dir=await testDirectory(t,"queued-steering-");
  const {allowed,excluded,database,profile}=await steeringFixture(dir);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const note="Include revised totals.";
  const model=await startFakeModel(t,async(body,res)=>{
    const text=body.messages.filter(m=>m.role==="user").map(m=>m.content).join(" ");
    if (text.includes("Hold first")) {
      started.resolve();
      await release.promise;
    }
    modelReply(res,body,{role:"assistant",content:text.includes(note)?"Updated":"Original"},{id:randomUUID(),model:"queue"});
  });
  t.after(()=>release.resolve());
  const {client}=await launchStack(t,{database,profile,model:{url:model.url,name:"queue"},
    env:{server:{HYPERBOT_MAX_ACTIVE_RUNS:"1"}}});
  const first=await client.createRun(allowed.id,"Hold first",randomUUID());
  await started.promise;
  const queued=await client.createRun(allowed.id,"Summarize",randomUUID());
  const denied=await client.createRun(excluded.id,"Other",randomUUID());
  const append=(run,key,attempt=0)=>client.steerRun(run.id,note,key,attempt,{onlyIfQueued:true});
  assert.equal((await client.getRun(queued.id)).state,"queued");
  await assert.rejects(append(first,"too-late"),{status:409,code:"steering_unavailable"});
  await assert.rejects(append(denied,"no-grant"),{status:409,code:"steering_unavailable"});
  await assert.rejects(client.steerRun(queued.id,note,"normal",0),{status:409,code:"steering_unavailable"});
  await assert.rejects(append(queued,"wrong",1),{status:409,code:"run_attempt_changed"});
  const receipt=await append(queued,"edit");
  assert.equal(receipt.status,"pending");
  assert.deepEqual(await append(queued,"edit"),receipt);
  release.resolve();
  const done=await client.waitForRun(queued.id,undefined,AbortSignal.timeout(10000));
  assert.equal(done.output,"Updated");
  const after=await append(queued,"edit");
  assert.equal(after.id,receipt.id);
  assert.equal(after.status,"received");
  await assert.rejects(append(queued,"late"),{status:409,code:"steering_unavailable"});
});

async function promptly(promise, message = "stalled provider was not interrupted") {
  const controller = new AbortController();
  try {
    const timeout = sleep(2500, undefined, { signal: controller.signal }).then(() => assert.fail(message));
    return await Promise.race([promise, timeout]);
  } finally { controller.abort(); }
}

test("Steer closes stalled provider requests and replaces a partial draft on the same attempt", { timeout: 35000 }, async t => {
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  const closed = [Promise.withResolvers(), Promise.withResolvers()];
  const finalStarted = Promise.withResolvers();
  const releaseFinal = Promise.withResolvers();
  const calls = [];
  const model = await startFakeModel(t, async (body, response) => {
    const meta = { id: randomUUID(), model: "interrupt" };
    if (!body.stream) return modelReply(response, body, { role: "assistant", content: "Ready." }, meta);
    const index = calls.push(body.messages) - 1;
    if (index >= 2) {
      finalStarted.resolve();
      await releaseFinal.promise;
      return modelReply(response, body, { role: "assistant", content: "Final version." }, meta);
    }
    response.on("close", () => closed[index].resolve());
    // Hold the first request before headers, then stop the next mid-stream.
    if (index === 1) startModelStream(response, meta).write({ content: "Abandoned draft." });
    started[index].resolve();
  });
  const { client } = await launchStack(t, { database: ":memory:", model: { name: "interrupt", url: model.url }, profile: "application" });
  const bot = await client.createBot("Editor", "Follow updates.");
  const chat = await client.createConversation(bot.id);
  const { runs: [run] } = await client.postMessage(chat.id, { input: "Original request." }, randomUUID());
  await started[0].promise;
  const key = randomUUID();
  const update = () => client.postMessage(chat.id, { input: "First revision.", steerIfActive: true }, key);
  const first = performance.now();
  const receipt = await update();
  assert.equal(receipt.steering.runId, run.id);
  await promptly(Promise.all([closed[0].promise, started[1].promise]));
  t.diagnostic(`Steer before headers to replacement request took ${Math.round(performance.now() - first)} ms`);
  const previewDeadline = AbortSignal.timeout(2500);
  while (!(await client.getRun(run.id)).outputPreview?.includes("Abandoned draft.")) {
    await sleep(20, undefined, { signal: previewDeadline });
  }
  assert.equal((await update()).steering.id, receipt.steering.id);
  await assert.rejects(client.steerRun(run.id, "Wrong attempt", randomUUID(), 1), { status: 409 });
  await sleep(100);
  assert.equal(calls.length, 2);
  const second = performance.now();
  try {
    await client.steerRun(run.id, "Final revision.", randomUUID(), 0);
    await promptly(Promise.all([closed[1].promise, finalStarted.promise]));
    t.diagnostic(`Mid-stream Steer to replacement request took ${Math.round(performance.now() - second)} ms`);
    assert.equal((await client.getRun(run.id)).outputPreview ?? null, null);
  } finally { releaseFinal.resolve(); }
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.output, "Final version.", done.error ?? done.output);
  assert.equal(done.attempt ?? 0, 0);
  assert.equal(calls.length, 3);
  const last = JSON.stringify(calls.at(-1));
  assert.ok(last.includes("Original request."));
  for (const instruction of ["First revision.", "Final revision."]) assert.equal(last.split(instruction).length, 2);
  assert.ok(!last.includes("Abandoned draft."));
  assert.deepEqual((await client.runSteering(run.id)).map(r => r.status), ["received", "received"]);
});

test("group Steer interrupts incomplete tool arguments before approval and preserves the room", { timeout: 35000 }, async t => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const calls = [];
  const model = await startFakeModel(t, (body, response) => {
    const meta = { id: randomUUID(), model: "group-interrupt" };
    if (!body.stream) return modelReply(response, body, { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' }, meta);
    calls.push(body.messages);
    if (calls.length > 1) return modelReply(response, body, { role: "assistant", content: "Updated answer." }, meta);
    response.on("close", closed.resolve);
    const stream = startModelStream(response, meta);
    stream.write({ tool_calls: [{ index: 0, id: "abandoned_write", type: "function",
      function: { name: "save_text_artifact", arguments: '{"name":"stale.txt","text":"' } }] });
    started.resolve();
  });
  const { client } = await launchStack(t, { database: ":memory:", model: { name: "group-interrupt", url: model.url }, profile: "application" });
  const bot = await client.createBot("Editor", "Follow updates.", { enabledTools: ["save_text_artifact"] });
  const room = await client.createGroup("Planning");
  await client.addGroupMember(room.id, "bot", bot.id);
  const post = input => client.postGroupMessage(room.id, { input, mentionedBotIds: [bot.id], steerIfActive: true }, randomUUID());
  const { runs: [run] } = await post("Original request.");
  await started.promise;
  const { steering, runs } = await post("No file. Reply in chat.");
  assert.equal(steering.runId, run.id);
  assert.deepEqual(runs, []);
  const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(5000));
  assert.equal(done.output, "Updated answer.", done.error ?? done.output);
  await promptly(closed.promise);
  assert.equal(calls.length, 2);
  assert.ok(JSON.stringify(calls[1]).includes(steering.id));
  assert.ok(!JSON.stringify(calls[1]).includes("stale.txt"));
  assert.deepEqual(await client.listActions(run.id), []);
  assert.deepEqual(await client.listArtifacts(run.id), []);
  assert.deepEqual((await client.listGroupMessages(room.id)).filter(m => m.authorKind === "bot").map(m => m.text), [done.output]);
});

test("steering a stalled opening line goes straight to the revised main request", { timeout: 25000 }, async t => {
  const opening = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const main = [];
  const model = await startFakeModel(t, (body, response) => {
    if (!body.stream) {
      response.on("close", closed.resolve);
      opening.resolve();
      return;
    }
    main.push(body.messages);
    if (main.length === 1) return;
    modelReply(response, body, { role: "assistant", content: "Updated." }, { id: randomUUID(), model: "deepseek-flash" });
  });
  const { client } = await launchStack(t, { database: ":memory:", model: { name: "deepseek-flash", url: model.url }, profile: "application" });
  const bot = await client.createBot("Editor", "Follow instructions.");
  const chat = await client.createConversation(bot.id);
  const forecast = "Research today's weather. We are planning an outdoor event with a morning setup and afternoon concert. "
    + "Compare hourly forecasts for both periods, paying attention to wind, rain, temperature and lightning. "
    + "Include the source and time of the latest update. Suggest when we should decide whether to move indoors.";
  const run = await client.sendMessage(chat.id, forecast, randomUUID());
  await opening.promise;
  const receipt = await client.steerRun(run.id, "Skip the research.", randomUUID(), 0);
  await promptly(closed.promise);
  const done = await client.waitForRun(run.id, undefined, t.signal);
  assert.equal(done.output, "Updated.", done.error ?? done.output);
  assert.equal(main.length, 2);
  assert.ok(JSON.stringify(main.at(-1)).includes(receipt.id));
});

test("private dispatch answers explicit status commands without disrupting active work and routes stop commands to cancelRun", { timeout: 25000 }, async t => {
  const started = Promise.withResolvers();
  const steered = Promise.withResolvers();
  let calls = 0;
  const model = await startFakeModel(t, (body, response) => {
    calls++;
    if (calls === 1) {
      started.resolve();
      return;
    }
    steered.resolve(body.messages);
  });
  const { client } = await launchStack(t, { database: ":memory:", model: { name: "deepseek-flash", url: model.url }, profile: "application" });
  const bot = await client.createBot("Assistant", "Follow instructions.");
  const chat = await client.createConversation(bot.id);
  const { runs: [run] } = await client.postMessage(chat.id, { input: "请帮我整理本月账单", steerIfActive: true }, randomUUID());
  await started.promise;

  // Only the explicit command can read status without interrupting the run.
  const statusRes = await client.controlConversation(chat.id, "status", randomUUID());
  assert.deepEqual(statusRes.runs, []);
  assert.equal(statusRes.steering, undefined);
  assert.match(statusRes.reply.text, /还在处理中/);
  assert.doesNotMatch(statusRes.reply.text, /长程|续跑|第.*轮|continuation/i);
  assert.equal((await client.getRun(run.id)).state, "running");

  // Ordinary prose must follow the selected delivery mode, even for an old shortcut.
  const steerRes = await client.postMessage(chat.id, { input: "/stop", steerIfActive: true }, randomUUID());
  assert.equal(steerRes.steering?.runId, run.id);
  assert.equal(steerRes.reply, undefined);
  await steered.promise;
  assert.equal((await client.getRun(run.id)).state, "running");

  // Explicit stop cancels the active run directly and confirms plainly.
  const stopRes = await client.controlConversation(chat.id, "cancel", randomUUID());
  assert.equal(stopRes.runs[0]?.state, "cancelled");
  assert.match(stopRes.reply.text, /已经停下来了/);
  assert.equal((await client.getRun(run.id)).state, "cancelled");
  await assert.rejects(client.controlConversation(chat.id, "cancel", randomUUID()),
    { status: 409, code: "steering_unavailable" });
  assert.equal(calls, 2);
});
