import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../../packages/persistence/dist/store.js";
import { ResultDeliveries } from "../../packages/persistence/dist/result-deliveries.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";

const principal = { userId: localOwnerId, appId: null, scopes: ["bots", "groups", "runs"] };

function openTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "hyperbot-persist-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "state.sqlite"));
  t.after(() => store.close());
  return store;
}

test("ResultDeliveries savepoints preserve Sqlite prepared-statement cache on success and rollback", (t) => {
  const store = openTempStore(t);
  const bot = store.createBot("CacheBot", "Be concise.", principal.userId);
  const group = store.groups.create("CacheGroup", principal.userId);
  store.groups.addMember(group.id, "bot", bot.id);

  const sub = store.postGroup(group.id, "hello", [bot.id], null, "k1", principal);
  assert.ok("dispatch" in sub);
  const runId = sub.dispatch.runs[0].id;

  // Prime a sentinel cached statement and verify its exact StatementSync reference survives delivery attempts.
  const sentinelSql = "SELECT 1 AS sentinel";
  const sentinelBefore = store.db.cached(sentinelSql);

  const delivery = store.deliveries.prepare(runId, group.id, null);
  const ok = store.db.transaction(() => store.deliveries.attempt(delivery, {
    kind: "message",
    groupId: group.id,
    runId,
    botId: bot.id,
    text: "published reply",
  }, () => {
    const msg = store.groups.insert(group.id, "bot", bot.id, bot.name, "published reply", [], null, runId, "chat");
    return msg.id;
  }));
  assert.equal(ok.status, "published");
  assert.strictEqual(store.db.cached(sentinelSql), sentinelBefore, "successful SAVEPOINT/RELEASE must not clear statement cache");

  // Also test the failure/ROLLBACK TO SAVEPOINT path with a failing publisher.
  const sub2 = store.postGroup(group.id, "hello 2", [bot.id], null, "k2", principal);
  assert.ok("dispatch" in sub2);
  const runId2 = sub2.dispatch.runs[0].id;
  const failingDeliveries = new ResultDeliveries(store.db, {
    id: "failing-test-publisher",
    version: "1",
    publish() { throw new Error("boom"); },
  });
  const delivery2 = failingDeliveries.prepare(runId2, group.id, null);
  const failed = store.db.transaction(() => failingDeliveries.attempt(delivery2, {
    kind: "message",
    groupId: group.id,
    runId: runId2,
    botId: bot.id,
    text: "should roll back",
  }, () => "never-committed"));
  assert.equal(failed.status, "pending");
  assert.equal(failed.attempts, 1);
  assert.strictEqual(store.db.cached(sentinelSql), sentinelBefore, "failed SAVEPOINT/ROLLBACK/RELEASE must not clear statement cache");
});

test("GroupTeamStore.progressBatch matches progress() across mixed coordinators and groupChatPage", (t) => {
  const store = openTempStore(t);
  const botA = store.createBot("CoordBot", "Coordinate.", principal.userId);
  const botB = store.createBot("DraftBotB", "Draft B.", principal.userId);
  const botC = store.createBot("DraftBotC", "Draft C.", principal.userId);
  const group = store.groups.create("TeamGroup", principal.userId);
  store.groups.addMember(group.id, "bot", botA.id);
  store.groups.addMember(group.id, "bot", botB.id);
  store.groups.addMember(group.id, "bot", botC.id);

  const sub1 = store.postGroup(group.id, "first task", [botA.id], null, "t1", principal);
  const sub2 = store.postGroup(group.id, "second task", [botB.id], null, "t2", principal);
  assert.ok("dispatch" in sub1 && "dispatch" in sub2);
  const coordRunId = sub1.dispatch.runs[0].id;
  const plainRunId = sub2.dispatch.runs[0].id;

  // Create 3 draft runs linked to coordRunId: 1 accepted+succeeded, 1 rejected, 1 superseded.
  const d1 = store.enqueue(botB.id, null, "draft 1", "d1", principal).run;
  const d2 = store.enqueue(botC.id, null, "draft 2", "d2", principal).run;
  const d3 = store.enqueue(botB.id, null, "draft 3", "d3", principal).run;
  store.db.cached("UPDATE runs SET state = 'succeeded' WHERE id = ?").run(d1.id);
  store.db.cached("UPDATE runs SET state = 'failed' WHERE id = ?").run(d2.id);

  const policy = { id: "test-planner", version: "1" };
  store.groupTeam.record(coordRunId, d1.id, policy, []);
  store.groupTeam.record(coordRunId, d2.id, policy, []);
  store.groupTeam.record(coordRunId, d3.id, policy, []);
  store.groupTeam.decide(d1.id, "accepted");
  store.groupTeam.decide(d2.id, "rejected");
  store.groupTeam.decide(d3.id, "superseded");

  const singleCoord = store.groupTeam.progress(coordRunId);
  const singlePlain = store.groupTeam.progress(plainRunId);
  const batch = store.groupTeam.progressBatch([coordRunId, plainRunId]);

  assert.deepEqual({ ...singleCoord }, { total: 2, completed: 1, unavailable: 1 });
  assert.equal(singlePlain, undefined);
  assert.deepEqual(batch.get(coordRunId), { ...singleCoord });
  assert.equal(batch.get(plainRunId), undefined);
  assert.equal(store.groupTeam.progressBatch([]).size, 0);

  // Verify groupChatPage attaches identical teamProgress through batched messageRuns.
  const page = store.groupChatPage(group.id, undefined, principal);
  assert.ok(page);
  const coordEntry = page.runs.find(({ run }) => run.id === coordRunId);
  const plainEntry = page.runs.find(({ run }) => run.id === plainRunId);
  assert.deepEqual(coordEntry?.run.teamProgress, { ...singleCoord });
  assert.equal(plainEntry?.run.teamProgress, undefined);
});
