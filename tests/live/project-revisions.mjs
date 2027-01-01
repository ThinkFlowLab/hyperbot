import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

// Opt-in. Use unpredictable labels and compare the actual persisted sessions,
// not the coordinator's claims about delegation.
for (const language of ["en", "zh"]) {
  test("interleaved public project revisions in " + language, {timeout: 300000}, async t => {
    const { model, url, key } = deepSeekSettings();
    const database = join(await testDirectory(t, "public-revisions-"), "test.sqlite");
    const {client} = await launchStack(t, { model:{name:model,url:url.href,key}, profile:"application", database });
    const home = await client.createBot("Home", "Coordinate independent reviews.");
    const team = await client.createAutomaticTeam("Planning",home.id,randomUUID());
    const db = new DatabaseSync(database, {readOnly:true});
    t.after(()=>db.close());
    const zh = language === "zh";
    const tag = () => randomUUID().slice(0,6);
    const a = (zh ? "南区-" : "Harbour-") + tag(), b = (zh ? "北区-" : "Airport-") + tag();
    const turns = [];
    async function send(input, replyToMessageId) {
      const {runs:[parent]} = await client.postGroupMessage(team.id, {input, mentionedBotIds:[home.id], replyToMessageId},randomUUID());
      await client.waitForRun(parent.id,undefined,AbortSignal.timeout(90000));
      const {runs, reply} = await client.groupRunContext(team.id,parent.id);
      const child = runs.find(r=>r.parentRunId===parent.id);
      const calls = db.prepare("SELECT status FROM tool_calls WHERE run_id=? AND name='delegate'").all(parent.id);
      const session = child && db.prepare("SELECT session_id FROM project_turns WHERE run_id=?").get(child.id)?.session_id;
      turns.push({session, bot:child?.botId, reply:reply?.id, ok:child?.state==="succeeded", calls:calls.length});
      t.diagnostic("turn "+turns.length+" delegate calls "+calls.length+" delivered "+!!session);
      return turns.at(-1);
    }
    const first = await send(zh ?
      `请新建一位独立的规划师负责项目「${a}」，比较每天 12 箱与 16 箱两个方案的周总量，给出建议。保留项目名。` :
      `Create a planning specialist to handle project "${a}". Compare weekly shipments for 12 and 16 crates daily and recommend one option. Keep the project name.`);
    const second = await send(zh ?
      `请同一个规划师负责独立的新项目「${b}」，比较每天 27 箱与 31 箱两个方案的周总量，给出建议。保留项目名。` :
      `Have the same specialist handle a separate new project "${b}". Compare weekly shipments for 27 and 31 crates daily and recommend one option. Keep the project name.`);
    const third = await send(zh ?
      `请原规划师修订项目「${a}」，改成每周五天，重新比较并推荐。` :
      `Have the original specialist revise project "${a}" for a five-day week. Recompare and recommend.`);
    const fourth = await send(zh ?
      "请原规划师修改这份方案，按每周四天重新比较。" :
      "Ask the specialist to revise this comparison for a four-day week.",second.reply);
    assert.ok(turns.every(r=>r.ok && r.session && r.reply), "missing specialist delivery");
    assert.equal(new Set(turns.map(r=>r.bot)).size,1);
    assert.notEqual(first.session, second.session);
    assert.equal(third.session, first.session);
    assert.equal(fourth.session, second.session);
    assert.deepEqual(turns.map(r=>r.calls),[1,1,1,1], "recovery is not a first-pass success");
  });
}

// No teammate hint on the comparison. Check persisted dispatch, including
// failed calls, before evaluating any revision or follow-up.
for (const [label, task] of [
  ["procurement", "采购 120 件。甲每件 32 元，满 3000 元打九五折，运费 90 元。乙每件 31 元，运费 60 元。预算 3800 元。比较含运费总价、核对预算并推荐，只写三行。"],
  ["meeting", "Compare two venues for 45 guests under a $900 cap. A costs $300 plus $13 per guest. B charges $18 per guest plus a 12% fee. Give totals and recommend a feasible option."],
  ["procurement repeat", "采购 80 件。甲单价 24 元，满 1800 元打九折，运费 80 元。乙单价 23 元，包邮。比较总价，核对 1850 元预算并推荐。"],
]) {
  test("first implicit comparison with an empty roster, " + label, { timeout: 180000 }, async t => {
    const { model, url, key } = deepSeekSettings();
    const database = join(await testDirectory(t, "first-assignment-"), "test.sqlite");
    const {client} = await launchStack(t, { model:{name:model,url:url.href,key}, profile:"application", database });
    const home = await client.createBot("Home", "Coordinate independent reviews.");
    const team = await client.createAutomaticTeam("Planning", home.id, randomUUID());
    const db = new DatabaseSync(database, {readOnly:true});
    t.after(() => db.close());
    async function send(input, expected) {
      const {runs:[parent]} = await client.postGroupMessage(team.id, {input, mentionedBotIds:[home.id]}, randomUUID());
      const result = await client.waitForRun(parent.id, undefined, AbortSignal.timeout(80000));
      assert.equal(result.state, "succeeded", result.lastModelFailure ?? result.error);
      const {runs, reply} = await client.groupRunContext(team.id, parent.id);
      const children = runs.filter(r => r.parentRunId === parent.id);
      const calls = db.prepare("SELECT count(*) n FROM tool_calls WHERE run_id=? AND name='delegate'").get(parent.id).n;
      t.diagnostic("delegate calls " + calls + ", children " + children.length);
      assert.equal(calls, expected);
      assert.equal(children.length, expected);
      assert.ok(reply?.text.trim());
      if (expected) {
        assert.equal(children[0].state, "succeeded");
        assert.notEqual(children[0].botId, home.id);
        assert.equal(reply.authorId, children[0].botId);
      } else assert.equal(reply.authorId, home.id);
    }
    await send("What is 4 + 5? Answer with the number.", 0);
    assert.equal((await client.listBots()).length, 1);
    await send(task, 1);
  });
}
