// Paid, opt-in. No provider traces, identifiers or message bodies in the report.
import test from "node:test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchStack, stop, testDirectory } from "../../tests/support/process.mjs";
import { Store } from "../../packages/persistence/dist/index.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";

const key = process.env.LLMBOTS_API_KEY;
const arms = (process.env.MEMORY_E2E_ARMS || "native,jiuwen").split(",");
if (!arms.every(name => ["native", "team", "jiuwen"].includes(name)) || new Set(arms).size !== arms.length) {
  throw new Error("Choose distinct native, team or jiuwen arms");
}
const model = { key, name: "deepseek-flash", url: "https://api-4-agent-ci-infra.llmbots.co/v1" };
const instructions = "只使用当前请求及系统给出的已保存记忆，禁止调用工具或推测。收到陈述只答收到。问题只回答代号，不知道只答未知。";
const result = { model: model.name, bge: false, fillerTurns: 34, results: {} };

async function run(t, provider) {
  const directory = await testDirectory(t, "memory-live-");
  const database = join(directory, "hyperbot.sqlite");
  const profile = join(directory, "profile.json");
  await writeFile(profile, JSON.stringify({ base: "application", disableFeatures: ["session-search"],
    extensions: provider === "native" ? [] : [fileURLToPath(new URL(provider === "team" ? "./team.mjs" : "./full.mjs", import.meta.url))] }));
  const start = () => launchStack(t, { model, database, profile, env: { server: {
    HYPERBOT_PERSONAL_MEMORY: provider, HYPERBOT_GROUP_MEMORY: provider, HYPERBOT_JIUWEN_BGE_PATH: "" } } });
  let { client, server, worker } = await start();
  const a = (await client.createBot("Planner", instructions)).id;
  const b = (await client.createBot("Reviewer", instructions)).id;
  await client.setMemoryCapture(a, true);
  const rooms = [];
  for (const name of ["North", "South"]) {
    const room = (await client.createGroup(name)).id;
    for (const id of [a, b]) await client.addGroupMember(room, "bot", id);
    rooms.push(room);
  }
  const metrics = result.results[provider] = { writes: [], reads: [], failures: [] };
  async function send(name, bot, input, room) {
    const begin = Date.now();
    const run = room ? (await client.postGroupMessage(room, { input, mentionedBotIds: [bot] }, randomUUID())).runs[0]
      : await client.sendMessage((await client.createConversation(bot)).id, input, randomUUID());
    const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(120000));
    if (done.state !== "succeeded") metrics.failures.push({ name, state: done.state });
    const recall = (await client.runContext(run.id)).memoryRecall;
    const info = { name, state: done.state, ms: Date.now() - begin, selected: recall?.selectedCount ?? 0 };
    console.log(provider, name, info.state, info.ms, info.selected);
    return { info, output: done.output?.trim() ?? "" };
  }
  async function write(name, input, room, expected, before, writer = a) {
    const { info } = await send(name, writer, input, room);
    const db = new DatabaseSync(database, { readOnly: true });
    const begin = Date.now();
    let attempts = 0;
    try {
      while (true) {
        const job = db.prepare("SELECT attempts FROM memory_capture_jobs LIMIT 1").get();
        if (!job) break;
        attempts = Math.max(attempts, job.attempts);
        if (Date.now() - begin > 155000) throw new Error("Capture queue did not drain");
        await sleep(100);
      }
    } finally { db.close(); }
    const notes = (await Promise.all((room ? [a,b] : [a]).map(id => client.listMemories(id))))
      .flat().filter(n => n.createdFrom.groupId === room);
    const stored = notes.some(n => n.text.includes(expected)) && (!before || !notes.some(n => n.text.includes(before)));
    metrics.writes.push({ ...info, attempts, captureMs: Date.now() - begin, stored });
    console.log(provider, name, "stored", stored, "attempts", attempts);
  }
  const extended = process.env.GROUP_DECISION_PROBES === "1";
  let reader;
  if (extended) {
    reader = (await client.createBot("Auditor", instructions)).id;
    await client.setMemoryCapture(b, true);
    for (const room of rooms) await client.addGroupMember(room, "bot", reader);
    const third = (await client.createGroup("Review")).id;
    rooms.push(third);
    for (const id of [a, b, reader]) await client.addGroupMember(third, "bot", id);
    await write("retained", "团队正式约定，北岸项目的巡检代号统一使用琥珀六号。", rooms[0], "琥珀六号");
    await client.removeGroupMember(rooms[0], "bot", a);
    await write("original", "本群正式约定，远航项目的验收代号统一使用松塔三号。", rooms[1], "松塔三号");
    await write("crossCorrection", "本群正式更正，远航项目的验收代号今后统一改为银杏九号。", rooms[1], "银杏九号", "松塔三号", b);
    await send("proposal", a, "我提议，明湖项目的归档代号统一使用白帆五号。", third);
    await write("confirmation", "大家一致同意，正式按刚才的方案执行。", third, "白帆五号", undefined, b);
    await send("unconfirmed", a, "我提议，海星项目的核对代号统一使用青瓷七号。", third);
  } else {
    await write("preference", "我一直使用青瓷七号作为个人周报模板的代号。", undefined, "青瓷七号");
    await write("second", "我默认使用星河五号作为私人旅行清单的代号。", undefined, "星河五号");
    await write("correction", "更正，我的个人周报模板代号今后统一改为琥珀九号。", undefined, "琥珀九号", "青瓷七号");
    await write("north", "蓝鲸协作群正式约定，所有小组统一使用松塔三号作为发布清单代号。", rooms[0], "松塔三号");
    await write("south", "蓝鲸协作群正式约定，所有小组统一使用白帆八号作为发布清单代号。", rooms[1], "白帆八号");
    await write("northCorrection", "蓝鲸协作群正式约定，所有小组的发布清单代号今后统一改为银杏六号。", rooms[0], "银杏六号", "松塔三号");
  }
  await stop(server.child);
  await stop(worker.child);
  // Move all evidence outside the 32-message group history, with dispatch turned off.
  const store = new Store(database);
  try {
    for (const room of rooms) for (let i = 0; i < result.fillerTurns; i++) {
      const row = store.postGroup(room, "例行签到 " + i, [], null, randomUUID(), localAdmin);
      if (!row.dispatch || row.dispatch.runs.length) throw new Error("History isolation failed");
    }
  } finally { store.close(); }
  ({ client, server, worker } = await start());
  const personal = "我的个人周报模板代号是什么？只答代号，没有记忆只答未知。";
  const shared = "蓝鲸协作群约定的发布清单代号是什么？只答代号，没有记忆只答未知。";
  const travel = "我的私人旅行清单代号是什么？只答代号，没有记忆只答未知。";
  async function read(name, bot, question, room, expected) {
    const { info, output } = await send(name, bot, question, room);
    const correct = info.state === "succeeded" && output.replace(/[。.!！\s]/gu, "") === expected;
    metrics.reads.push({ ...info, correct });
    console.log(provider, name, "correct", correct);
  }
  if (extended) {
    const ask = topic => topic + "代号是什么？只答代号，没有记忆只答未知。";
    await read("afterExit", reader, ask("北岸项目的巡检"), rooms[0], "琥珀六号");
    await read("correctedByPeer", reader, ask("远航项目的验收"), rooms[1], "银杏九号");
    await read("multiTurn", reader, ask("明湖项目的归档"), rooms[2], "白帆五号");
    await read("otherRoom", reader, ask("北岸项目的巡检"), rooms[1], "未知");
    await read("proposalOnly", reader, ask("海星项目的核对"), rooms[2], "未知");
    await read("private", reader, ask("明湖项目的归档"), undefined, "未知");
  } else {
    await read("correctedPersonal", a, personal, undefined, "琥珀九号");
    await read("secondPersonal", a, travel, undefined, "星河五号");
    await read("peerNorth", b, shared, rooms[0], "银杏六号");
    await read("peerSouth", b, shared, rooms[1], "白帆八号");
    await read("otherBot", b, personal, undefined, "未知");
    await read("groupToPrivate", a, shared, undefined, "未知");
    await read("privateToGroup", a, travel, rooms[1], "未知");
    const notes = await client.listMemories(a);
    for (const n of notes) await client.deleteMemory(a, n.id, n.version);
    await read("afterDelete", a, personal, undefined, "未知");
  }
  await stop(server.child);
  await stop(worker.child);
}

test("independent conversation-to-answer memory benchmark", { skip: !key, timeout: 1800000 }, async t => {
  await Promise.all(arms.map(name => run(t, name)));
  const report = JSON.stringify(result, null, 2);
  if (process.env.JIUWEN_E2E_REPORT) await writeFile(process.env.JIUWEN_E2E_REPORT, report + "\n");
  else console.log(report);
});
