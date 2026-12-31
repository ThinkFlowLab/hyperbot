import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApi } from "../../packages/http/dist/api.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient, HyperbotHttpError } from "../../packages/sdk/dist/index.js";

const ms = (value) => Date.parse(value);

async function setupServer(t, { clock, features } = {}) {
  let now = clock ? clock() : ms("2027-02-01T00:00Z");
  const getClock = clock ?? (() => now);
  const store = new Store(":memory:", features);
  const adminToken = `admin-${randomUUID()}`;
  const app = createApi({
    store,
    token: adminToken,
    memories: store,
    compressor: new RecentTurns(),
    retriever: new KeywordMemories(),
    logger: false,
    clock: getClock,
    schedulePollMs: 60_000,
    runtime: { async execute({ runId }) { return { protocol: 1, runId, output: "Schedule done" }; } },
  });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, adminToken);
  return { app, store, address, admin, setNow: (v) => { now = v; } };
}

test("PATCH /v1/schedules/:id updates fields, destinations, recomputes nextRunAt, and validates inputs", async (t) => {
  let now = ms("2027-02-01T00:00Z");
  const { admin } = await setupServer(t, { clock: () => now });
  const bot = await admin.createBot("Planner", "Plan tasks.");
  const helper = await admin.createBot("Reviewer", "Review tasks.");
  const conv = await admin.createConversation(bot.id);
  const group = await admin.createGroup("Ops Room");
  await admin.addGroupMember(group.id, "bot", bot.id);
  await admin.addGroupMember(group.id, "bot", helper.id);

  const created = await admin.createSchedule({
    botId: bot.id,
    name: "Initial brief",
    instruction: "Write initial brief",
    startAtLocal: "2027-02-02T09:00",
    timeZone: "UTC",
    cadence: "daily",
    conversationId: conv.id,
  });
  assert.equal(created.conversationId, conv.id);
  assert.equal(created.nextRunAt, "2027-02-02T09:00:00.000Z");

  // Non-timing edit preserves nextRunAt and existing destination when omitted
  const renamed = await admin.updateSchedule(created.id, {
    name: "Morning brief",
    instruction: "Write updated morning brief",
  });
  assert.equal(renamed.name, "Morning brief");
  assert.equal(renamed.instruction, "Write updated morning brief");
  assert.equal(renamed.conversationId, conv.id);
  assert.equal(renamed.nextRunAt, "2027-02-02T09:00:00.000Z");

  // Switch destination to group with handoff and update timing + cadence
  const movedToGroup = await admin.updateSchedule(created.id, {
    startAtLocal: "2027-02-03T10:30",
    timeZone: "Asia/Shanghai",
    cadence: "weekdays",
    groupId: group.id,
    handoffBotId: helper.id,
  });
  assert.equal(movedToGroup.conversationId, null);
  assert.equal(movedToGroup.groupId, group.id);
  assert.equal(movedToGroup.handoffBotId, helper.id);
  assert.equal(movedToGroup.cadence, "weekdays");
  assert.equal(movedToGroup.timeZone, "Asia/Shanghai");
  assert.equal(movedToGroup.nextRunAt, "2027-02-03T02:30:00.000Z");

  // Clear destination to task output only
  const outputOnly = await admin.updateSchedule(created.id, {
    conversationId: null,
    groupId: null,
    handoffBotId: null,
  });
  assert.equal(outputOnly.conversationId, null);
  assert.equal(outputOnly.groupId, null);
  assert.equal(outputOnly.handoffBotId, null);
  assert.equal(outputOnly.nextRunAt, "2027-02-03T02:30:00.000Z");

  // Reject past one-time schedule on edit
  await assert.rejects(
    admin.updateSchedule(created.id, { startAtLocal: "2027-01-15T09:00", cadence: "once", timeZone: "UTC" }),
    (error) => error instanceof HyperbotHttpError && error.status === 400 && error.code === "schedule_must_be_in_future",
  );

  // Reject empty or unknown fields
  await assert.rejects(
    admin.updateSchedule(created.id, {}),
    (error) => error instanceof HyperbotHttpError && error.status === 400 && error.code === "invalid_schedule",
  );
  await assert.rejects(
    admin.updateSchedule(created.id, { unknownField: "x" }),
    (error) => error instanceof HyperbotHttpError && error.status === 400 && error.code === "invalid_schedule",
  );

  // Reject handoff without group
  await assert.rejects(
    admin.updateSchedule(created.id, { handoffBotId: helper.id }),
    (error) => error instanceof HyperbotHttpError && error.status === 400 && error.code === "invalid_schedule",
  );
});

test("PATCH and DELETE /v1/schedules/:id enforce ownership, destination validation, feature gating, and idempotency", async (t) => {
  let now = ms("2027-02-01T00:00Z");
  const { admin, address } = await setupServer(t, { clock: () => now });
  const alice = await admin.createUser("Alice");
  const bob = await admin.createUser("Bob");
  const appEntry = await admin.createApplication("Schedule App", ["bots", "groups"]);
  const aliceClient = new HyperbotClient(address, await admin.issueAppCredential(appEntry.id, alice.id));
  const bobClient = new HyperbotClient(address, await admin.issueAppCredential(appEntry.id, bob.id));

  const aliceBot = await aliceClient.createBot("Alice Bot", "Assist.");
  const bobGroup = await bobClient.createGroup("Bob Private Group");
  const schedule = await aliceClient.createSchedule({
    botId: aliceBot.id,
    name: "Alice task",
    instruction: "Check status",
    startAtLocal: "2027-02-02T09:00",
    timeZone: "UTC",
    cadence: "once",
  });

  // Non-owner cannot PATCH or DELETE
  await assert.rejects(
    bobClient.updateSchedule(schedule.id, { name: "Hijacked" }),
    (error) => error instanceof HyperbotHttpError && error.status === 404 && error.code === "schedule_not_found",
  );
  await assert.rejects(
    bobClient.deleteSchedule(schedule.id),
    (error) => error instanceof HyperbotHttpError && error.status === 404 && error.code === "schedule_not_found",
  );

  // Cannot edit destination to an unauthorized group
  await assert.rejects(
    aliceClient.updateSchedule(schedule.id, { groupId: bobGroup.id }),
    (error) => error instanceof HyperbotHttpError && error.status === 404 && error.code === "automation_destination_unavailable",
  );

  // Idempotent PATCH replay succeeds even after clock advances past startAtLocal; conflicting payload returns 409
  const patchKey = randomUUID();
  const patched = await aliceClient.updateSchedule(schedule.id, {
    name: "Alice updated",
    startAtLocal: "2027-02-02T10:00",
    cadence: "once",
    timeZone: "UTC",
  }, patchKey);
  assert.equal(patched.name, "Alice updated");
  now = ms("2027-02-02T11:00Z");
  const replayed = await aliceClient.updateSchedule(schedule.id, {
    name: "Alice updated",
    startAtLocal: "2027-02-02T10:00",
    cadence: "once",
    timeZone: "UTC",
  }, patchKey);
  assert.deepEqual(replayed, patched);
  await assert.rejects(
    aliceClient.updateSchedule(schedule.id, {
      name: "Different name",
      startAtLocal: "2027-02-02T10:00",
      cadence: "once",
      timeZone: "UTC",
    }, patchKey),
    (error) => error instanceof HyperbotHttpError && error.status === 409 && error.code === "idempotency_conflict",
  );

  // Run once so schedule_occurrences has a row, then DELETE cleanly
  const occurrence = await aliceClient.runScheduleNow(schedule.id, randomUUID());
  assert.equal(occurrence.status, "enqueued");
  assert.equal((await aliceClient.scheduleHistory(schedule.id)).length, 1);

  const deleteKey = randomUUID();
  await aliceClient.deleteSchedule(schedule.id, deleteKey);
  assert.deepEqual(await aliceClient.listSchedules(), []);

  // Idempotent DELETE replay returns 204; different/no key returns 404
  await aliceClient.deleteSchedule(schedule.id, deleteKey);
  await assert.rejects(
    aliceClient.deleteSchedule(schedule.id),
    (error) => error instanceof HyperbotHttpError && error.status === 404 && error.code === "schedule_not_found",
  );
  await assert.rejects(
    aliceClient.runScheduleNow(schedule.id, randomUUID()),
    (error) => error instanceof HyperbotHttpError && error.status === 404 && error.code === "schedule_not_found",
  );
});

test("destination authorization is revalidated before every run and delivery after schedule edits", async (t) => {
  let now = ms("2027-02-01T00:00Z");
  const { admin, store } = await setupServer(t, { clock: () => now });
  const bot = await admin.createBot("Reporter", "Report updates.");
  const groupA = await admin.createGroup("Group A");
  const groupB = await admin.createGroup("Group B");
  await admin.addGroupMember(groupA.id, "bot", bot.id);
  await admin.addGroupMember(groupB.id, "bot", bot.id);

  const schedule = await admin.createSchedule({
    botId: bot.id,
    name: "Status digest",
    instruction: "Post digest",
    startAtLocal: "2027-02-01T01:00",
    timeZone: "UTC",
    cadence: "daily",
    groupId: groupA.id,
  });

  // Edit destination from Group A to Group B
  const edited = await admin.updateSchedule(schedule.id, { groupId: groupB.id });
  assert.equal(edited.groupId, groupB.id);

  // Revoke Bot membership in Group B before the scheduled run
  await admin.removeGroupMember(groupB.id, "bot", bot.id);

  // Manual run must fail destination authorization
  await assert.rejects(
    admin.runScheduleNow(schedule.id, randomUUID()),
    (error) => error instanceof HyperbotHttpError && error.status === 404 && error.code === "automation_destination_unavailable",
  );

  // Automatic run must record authorization_revoked and NOT deliver to Group B
  const dueTime = ms("2027-02-01T01:00Z");
  const automatic = store.processScheduledRun(schedule.id, dueTime, dueTime - 1_000);
  assert.equal(automatic.status, "authorization_revoked");
  assert.equal(automatic.runId, null);
  assert.deepEqual(await admin.listGroupMessages(groupB.id), []);

  // Re-add Bot, enqueue a manual run, then remove Bot before execution/delivery
  await admin.addGroupMember(groupB.id, "bot", bot.id);
  const manual = store.runScheduleNow(schedule.id, randomUUID(), dueTime + 1_000);
  assert.equal(manual.status, "enqueued");
  const messagesBeforeRevoke = await admin.listGroupMessages(groupB.id);
  await admin.removeGroupMember(groupB.id, "bot", bot.id);
  // Store claim/authorization must refuse to deliver a bot reply once destination authorization is revoked
  const claimed = store.claim();
  assert.equal(claimed, undefined);
  assert.equal((await admin.listGroupMessages(groupB.id)).length, messagesBeforeRevoke.length);
});

test("PATCH and DELETE /v1/schedules/:id respect schedules and destination feature flags", async (t) => {
  const { admin: disabledAdmin } = await setupServer(t, {
    features: new FeatureSwitches("schedules"),
  });
  await assert.rejects(
    disabledAdmin.updateSchedule("any-id", { name: "Blocked" }),
    (error) => error instanceof HyperbotHttpError && error.status === 503 && error.code === "capability_unavailable",
  );
  await assert.rejects(
    disabledAdmin.deleteSchedule("any-id"),
    (error) => error instanceof HyperbotHttpError && error.status === 503 && error.code === "capability_unavailable",
  );

  const { admin: noGroupsAdmin } = await setupServer(t, {
    features: new FeatureSwitches("group-chat"),
  });
  const bot = await noGroupsAdmin.createBot("Solo", "Solo work.");
  const sched = await noGroupsAdmin.createSchedule({
    botId: bot.id,
    name: "Solo task",
    instruction: "Work",
    startAtLocal: "2027-02-02T09:00",
    timeZone: "UTC",
    cadence: "once",
  });
  await assert.rejects(
    noGroupsAdmin.updateSchedule(sched.id, { groupId: "some-group" }),
    (error) => error instanceof HyperbotHttpError && error.status === 503 && error.code === "capability_unavailable",
  );
});
