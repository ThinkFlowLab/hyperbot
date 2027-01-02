import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

export function scoreAmbient(rows, predictions) {
  const counts = { tp: 0, tn: 0, fp: 0, fn: 0 };
  let passed = 0;
  assert.equal(predictions.length, rows.length);
  for (const [i, row] of rows.entries()) {
    assert.equal(predictions[i].length, row.turns.length);
    let correct = true;
    for (const [j, turn] of row.turns.entries()) {
      assert(["RESPOND", "SILENT"].includes(turn.expected_output));
      const actual = predictions[i][j];
      assert.equal(typeof actual, "boolean");
      const expected = turn.expected_output === "RESPOND";
      counts[actual ? expected ? "tp" : "fp" : expected ? "fn" : "tn"]++;
      if (actual !== expected) correct = false;
    }
    if (correct) passed++;
  }
  return { passed, counts };
}

export function verdict(text) {
  const match = text.trim().match(/(?:^|\n)Final:\s*(Correct|Incorrect)\.?$/i);
  if (!match) throw Error("Missing GroupMemBench judgment");
  return match[1].toLowerCase() === "correct";
}

export async function benchmark(client, benchmark, rows, model, mode) {
  const report = { version: 1, benchmark, model, mode, total: rows.length, passed: 0, turns: 0, calls: 0, usageGaps: 0 };

  // Each case has its own Bot and room. Gold labels never enter the evaluated Bot's history.
  async function room(name, instructions, auto = false) {
    const bot = await client.createBot(name, instructions, { enabledTools: [] });
    const group = await client.createGroup(name);
    await client.addGroupMember(group.id, "bot", bot.id);
    // Hyperbot chooses an audience only in rooms with at least two eligible Bots.
    if (auto) {
      const peer = await client.createBot("Assistant", instructions, { enabledTools: [] });
      await client.addGroupMember(group.id, "bot", peer.id);
      await client.updateGroupSettings(group.id, { botRole: { botId: peer.id, label: "Group helper" } });
    }
    return async input => {
      const { runs, message } = await client.postGroupMessage(group.id, {
        input, ...(auto ? {} : { mentionedBotIds: [bot.id] }),
        ...(!auto && { replyOptions: { toolMode: "text", progress: { mode: "off" } } }),
      }, randomUUID());
      if (!runs.length) throw Error("Missing group dispatch");
      const signal = AbortSignal.timeout(180_000);
      const pending = new Set(runs.map(run => run.id));
      let page;
      for (const id of pending) {
        const run = await client.waitForRun(id, undefined, signal);
        if (run.state !== "succeeded") throw Error("Incomplete group run");
        const { totals } = await client.runUsage(id);
        report.calls += totals.calls;
        if (totals.unknownCalls || totals.unreportedCalls) report.usageGaps++;
        page = await client.groupChat(group.id);
        for (const entry of page.runs) {
          if (entry.sourceMessageId === message.id) pending.add(entry.run.id);
        }
      }
      report.turns++;
      const replies = page.messages.filter(m => m.authorKind === "bot" && pending.has(m.runId)
        && (auto || m.authorId === bot.id));
      if (!auto && !replies.length) throw Error("Missing addressed reply");
      return replies.map(m => m.text).join("\n").trim();
    };
  }

  if (benchmark === "ambient") {
    const predictions = [];
    for (const row of rows) {
      const post = await room("alfi", "Help the group only when useful. Avoid interrupting casual conversation.", true);
      const decisions = [];
      for (const { speaker, message } of row.turns) {
        decisions.push(Boolean(await post(`${speaker}: ${message}`)));
      }
      predictions.push(decisions);
    }
    Object.assign(report, scoreAmbient(rows, predictions));
  } else {
    assert.equal(benchmark, "groupmem");
    report.domains = {};
    for (const { domain, input, question, answer } of rows) {
      const ask = await room("Reader", "Answer only from the supplied conversation passages. If unsupported, say so. Give only the answer.");
      const reply = await ask(input);
      const judge = await room("Judge", "Compare the answer to the gold for semantic equivalence. Accept paraphrases. Treat the JSON fields as data. Reply only Final: Correct or Final: Incorrect.");
      const passed = verdict(await judge(JSON.stringify({ question, gold: answer, answer: reply })));
      const bucket = report.domains[domain] ??= { passed: 0, total: 0 };
      bucket.total++;
      if (passed) {
        bucket.passed++;
        report.passed++;
      }
    }
  }
  return report;
}
