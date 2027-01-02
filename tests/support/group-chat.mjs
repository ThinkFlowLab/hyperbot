import { randomUUID } from "node:crypto";
import { mode, sampleGroups } from "./rotation.mjs";

// Only the first speaker receives the source value in sequential cases.
export const bank = [
  ["release", "parallel", "Report the release date.", "Report the build number.", "May 12, build 38.", "May 12", "38"],
  ["stock", "parallel", "Report units left.", "Report units sold.", "Started with 90 units and sold 34.", "56", "34"],
  ["train", "parallel", "只回复车次。", "只回复站台号（数字）。", "G102 次改到 7 号站台，原站台为 3。", "G102", "7"],
  ["triage", "parallel", "Return the open ticket ID.", "Return the closed ticket ID.", "T9 closed, T5 reopened.", "T5", "T9"],
  ["invoice", "sequential", "Report the subtotal: 42.", "Add 8 to the first reply.", "Compute the final bill.", "42", "50"],
  ["dispatch", "sequential", "Report the depot code: XZ.", "Append -7 to the first reply.", "Prepare the dispatch label.", "XZ", "XZ-7"],
  ["meeting", "sequential", "只回复原定时间 14:30。", "将前一位的时间推迟 45 分钟，只回复 HH:MM。", "更新会议时间。", "14:30", "15:15"],
  ["priority", "sequential", "Report incident severity: P1.", "Reply PAGE for P1, otherwise HOLD, based on the first reply.", "Triage the incident.", "P1", "PAGE"],
].map(([id, kind, first, second, input, a, b]) => ({ id, kind, roles: [first, second], input, expected: [a, b] }));

export function scoreDelivery(task, ids, runs, messages) {
  const replies = messages.filter(m => m.authorKind === "bot");
  if (runs.length !== ids.length || replies.length !== ids.length) return false;
  return ids.every((id, i) => {
    const reply = task.kind === "parallel" ? replies.find(m => m.authorId === id) : replies[i];
    const run = runs.find(r => r.botId === id);
    return reply?.authorId === id && !!run && reply.runId === run.id
      && reply.text.trim() === task.expected[i];
  });
}

export async function benchmark(client, model) {
  const tasks = sampleGroups(bank, task => task.kind, () => 2);
  const report = { version: 1, benchmark: "group-chat", model, mode, passed: 0, total: tasks.length,
    parallel: { passed: 0, total: 0 }, sequential: { passed: 0, total: 0 },
    turns: 0, calls: 0, usageGaps: 0, cases: [] };
  for (const task of tasks) {
    const group = await client.createGroup(task.id);
    const ids = [];
    for (const [i, role] of task.roles.entries()) {
      const bot = await client.createBot(task.id + (i ? "-second" : "-first"),
        role + " Reply with the bare value only, without labels, units, Markdown or explanation.");
      await client.addGroupMember(group.id, "bot", bot.id);
      ids.push(bot.id);
    }
    await client.updateGroupSettings(group.id, { mentionsOnly: true });
    const { runs } = await client.postGroupMessage(group.id, {
      input: task.input + " Follow your assigned role. Return only your own value.",
      mentionedBotIds: ids, replyMode: task.kind,
    }, randomUUID());
    const signal = AbortSignal.timeout(180_000);
    const finals = await Promise.all(runs.map(run => client.waitForRun(run.id, undefined, signal)));
    for (const run of finals) {
      if (run.state !== "succeeded") throw Error("Incomplete group run: " + task.id);
      const { totals } = await client.runUsage(run.id);
      report.turns++;
      report.calls += totals.calls;
      if (totals.unknownCalls || totals.unreportedCalls) report.usageGaps++;
    }
    const page = await client.groupChat(group.id);
    const passed = page.runs.length === ids.length && scoreDelivery(task, ids, runs, page.messages);
    report.cases.push({ id: task.id, kind: task.kind, passed });
    report[task.kind].total++;
    if (passed) {
      report.passed++;
      report[task.kind].passed++;
    }
  }
  return report;
}
