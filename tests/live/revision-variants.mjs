import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Store } from "../../packages/persistence/dist/store.js";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { launchStack, testDirectory } from "../support/process.mjs";

// Vary both the subject and the fields changed. Score the final answer
// independently of the specialist's output and the editing turn.
const prefix = randomUUID().slice(0, 6);
const size = randomInt(7, 18);
const cartons = randomInt(21, 64);
const changes = [randomInt(51, 65), randomInt(71, 89)];
for (const [label, task, edits, expected] of [
  ["inventory", `Delegate to a new inventory analyst to produce a 24-line loading manifest. Each truck
   carries ${cartons} cartons of 12 units each. Reserve 40 units from the entire fleet. Verify independently,
   then return only the net units as an integer.`,
    [`Update that assignment now. Each carton has ${size} units. Change the total reserve to 57.
      Preserve everything else. Return only the revised net integer after the analyst checks.`],
    String(Array.from({length:24},()=>cartons*size).reduce((a,b)=>a+b)-57)],
  ["format", `请新建一位独立编辑并委派他为活动设计 25 项筹备清单，活动代号为 ${prefix}，在苏州，星期三开始。
   你收到他的清单后，只返回 代号/城市/星期，不加其他文字。`,
    ["请立即修改正在进行的那份任务，地点改为杭州，星期五开始。代号保留。收到清单后只输出 代号/城市/星期。"],
    prefix+"/杭州/星期五"],
  ["supersession", `Delegate to a new independent planner to detail the daily staffing of 45 shifts,
   originally 40 staff per shift plus 9 relief staff per shift. Have them detail each shift and cross-check.
   After the planner returns, report just the total assignments as one integer.`,
    [`Amend this active assignment now. Replace the 40 with ${changes[0]} per shift, leaving the relief count intact.`,
     `Amend that same running assignment again. Set the regular headcount to ${changes[1]} per shift instead.
      Keep all other inputs. Return just the revised total as an integer after verification.`],
    String(45*(changes[1]+9))],
]) {
  test("private revision with " + label, {timeout: 230000}, async t => {
    const {model,url,key} = deepSeekSettings();
    const database = join(await testDirectory(t,"revision-live-"),"chat.sqlite");
    const store = new Store(database);
    const owner = store.createBot("Coordinator", "Coordinate the owner's assignments.");
    store.close();
    const {client} = await launchStack(t, {
      model:{name:model,url:url.href,key},database,profile:"personal",env:{server:{HYPERBOT_PRIVATE_SPECIALISTS:"1"}}
    });
    const chat = await client.createConversation(owner.id);
    const db = new DatabaseSync(database,{readOnly:true});
    t.after(()=>db.close());
    const send = input=>client.sendMessage(chat.id,input,randomUUID());
    const wait = run=>client.waitForRun(run.id,undefined,t.signal);
    const first = await send(task);
    const active = db.prepare("SELECT id FROM runs WHERE parent_run_id=? AND state='running'");
    const deadline = Date.now()+45000;
    while (!active.get(first.id) && Date.now()<deadline) await sleep(100);
    const child = active.get(first.id);
    assert.ok(child, "No active recipient");
    for (const edit of edits) {
      const ack = await wait(await send(edit));
      assert.equal(ack.state,"succeeded");
      assert.equal(ack.output,"Change submitted.");
    }
    const result = await wait(first);
    const calls = db.prepare("SELECT content FROM tool_calls WHERE run_id=? AND binding='peer:send' AND status='complete'").all(first.id);
    assert.equal(calls.length,1);
    const receipt = JSON.parse(calls[0].content);
    assert.equal(receipt.receipt,child.id);
    assert.equal(receipt.received_amendments?.length,edits.length);
    assert.deepEqual(receipt.owner_updates,edits);
    assert.equal(result.output.trim(),expected);
  });
}
