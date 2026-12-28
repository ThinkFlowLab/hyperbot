import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { LocalTextTools, ToolRegistry } from "../packages/execution/dist/tools.js";
import { Store } from "../packages/persistence/dist/store.js";
import { modelReply, startFakeModel } from "./support/openai.mjs";
import { launchStack, testDirectory } from "./support/process.mjs";

test("arithmetic needs a grant and returns exact results or a bounded input error", async () => {
  const tools = new LocalTextTools();
  const registry = new ToolRegistry([tools]);
  const name = "calculate_arithmetic";
  const available = enabled => registry.availableLocal({}, new Set(enabled)).some(x => x.definition.name === name);
  assert.equal(available([]), false);
  assert.equal(available([name]), true);
  const calculate = async expression => JSON.parse((await tools.execute(name, {expression},
    {signal: new AbortController().signal})).content);
  for (const [expression, value] of [
    ["0.1 + 0.2", "0.3"], ["(0-13)*4+3", "-49"], ["7/3", "7/3"], ["1/3*3","1"],
    ["9007199254740993 + 1","9007199254740994"], ["4 / -8","-0.5"], ["9-2-1", "6"],
    ["30*(21+79)/2*(37-22)-30*57","20790"], ["27*((38+64)/2*(21-24)-13)","-4482"],
    ["35*(18+3*34/2)*(43-16)-35*61","63070"],
  ]) assert.deepEqual(await calculate(expression), {expression, value});
  for (const expression of ["", "1/0", "1/(2-2)", "2(3)", "2 4", "1+2)", "(", "1.2.3", "Math.random()",
    "2**8", "1".repeat(513), "(".repeat(40)+"2"+")".repeat(40)]) {
    assert.equal((await calculate(expression)).error,"invalid_arithmetic");
  }
});

test("a private specialist verifies a calculation through the sender's live grant", {timeout: 30000}, async t => {
  const database = join(await testDirectory(t, "private-math-"), "chat.sqlite");
  const store = new Store(database);
  const owner = store.createBot("Owner", "Coordinate");
  store.tools.setEnabled(owner.id,"calculate_arithmetic",true);
  store.close();
  const seen = [];
  const model = await startFakeModel(t, (body,res) => {
    const reply = (content,extra = {}) => modelReply(res,body,{role:"assistant",content,...extra},
      {id:randomUUID(),model:"peer"});
    const call = (name,args) => reply(null,{tool_calls:[{type:"function",id:randomUUID(),
      function:{name,arguments:JSON.stringify(args)}}]});
    const last = body.messages.at(-1);
    if (last.role === "tool") {
      const result = JSON.parse(last.content);
      if (result.value) seen.push(result.value);
      return reply(result.value ?? result.reply ?? "unverified");
    }
    const names = body.tools?.map(t=>t.function.name) ?? [];
    if (!names.includes("calculate_arithmetic")) return reply("unavailable");
    if (!names.includes("send_bot_message")) return call("calculate_arithmetic",{expression:"17*(45-6)"});
    return call("send_bot_message",{bot_id:"new",project:"Audit",message:"Verify the total",artifact_ids:[],
      role:{name:"Reviewer",description:"Verify totals",instructions:"Recompute",capabilities:["accounting"]}});
  });
  const {client} = await launchStack(t,{model:{name:"peer",url:model.url},database,profile:"personal",
    env:{server:{HYPERBOT_PRIVATE_SPECIALISTS:"1"}}});
  const chat = await client.createConversation(owner.id);
  const run = await client.sendMessage(chat.id,"Delegate a calculation",randomUUID());
  const done = await client.waitForRun(run.id,undefined,AbortSignal.timeout(15000));
  assert.equal(done.output,"663");
  assert.deepEqual(seen,["663"]);
});
