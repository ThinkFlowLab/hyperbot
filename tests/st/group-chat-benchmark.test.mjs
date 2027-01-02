import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { answer, nativeProduct } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { benchmark, scoreAmbient, verdict } from "../support/group-chat.mjs";

test("Ambient requires every turn and counts both error directions", () => {
  const rows = [{ turns: ["RESPOND", "SILENT", "SILENT", "RESPOND"].map(expected_output => ({ expected_output })) }];
  assert.deepEqual(scoreAmbient(rows, [[true, false, true, false]]), {
    passed: 0, counts: { tp: 1, tn: 1, fp: 1, fn: 1 },
  });
  assert.equal(scoreAmbient(rows, [[true, false, false, true]]).passed, 1);
  assert.throws(() => scoreAmbient(rows, [[]]));
});

test("GroupMemBench rejects missing verdicts", () => {
  assert(verdict("Final: Correct"));
  assert(!verdict("Final: Incorrect"));
  assert.throws(() => verdict("uncertain"));
});

if (process.env.GROUP_DATA) {
  test("replay a pinned public case through the SDK before live evaluation", { timeout: 120_000 }, async t => {
    const [row] = JSON.parse(await readFile(process.env.GROUP_DATA, "utf8"));
    const { client } = await nativeProduct(t, body => {
      const system = body.messages[0].content;
      if (system.startsWith("Choose the audience")) return answer(JSON.stringify({
        intent: "archive", confidence: "high", participation: "silent", audience: "NONE", botIds: [],
      }));
      if (system.includes('"decision":"ignore|respond|intervene"')) {
        return answer(JSON.stringify({ decision: "ignore", effort: "quick", reason: "fixture" }));
      }
      return answer(system.includes("semantic equivalence") ? "Final: Incorrect" : "unsupported");
    });
    const report = await benchmark(client, process.env.GROUP_TRACK, [row], "fixture", "sample");
    assert.equal(report.turns, row.turns?.length ?? 2);
    assert.equal(report.passed, Number(row.turns?.every(turn => turn.expected_output === "SILENT") ?? false));
    if (row.turns) assert.equal(report.counts.fp, 0);
  });
}
