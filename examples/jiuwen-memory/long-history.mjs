// Paid opt-in LongMemEval_S comparison. Keep per-question outcomes in memory only.
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deepSeekSettings } from "../../tests/support/live-dependencies.mjs";
import { evaluate } from "../../tests/support/long-memory.mjs";
import { testDirectory } from "../../tests/support/process.mjs";

test("LongMemEval_S native and Jiuwen history ranking", async t => {
  const { model: name, key, url } = deepSeekSettings();
  delete process.env.LLMBOTS_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const folder = process.argv[2];
  const full = process.argv[3] === "full";
  const history = fileURLToPath(new URL("./history.json", import.meta.url));
  const results = { bge: Boolean(process.env.HYPERBOT_JIUWEN_BGE_PATH) };
  const scores = {};
  const temp = await testDirectory(t, "paired-history-");
  try {
    for (const [arm, profile] of Object.entries({ native: "application", jiuwen: history })) {
      // Each arm gets its own fresh set of Bots, a separate database and the stock four workers.
      await t.test(arm, async sub => {
        const reportPath = join(temp, arm + ".json");
        if (arm === "jiuwen") process.env.JIUWEN_HISTORY_COUNTS = join(temp, "counts.json");
        scores[arm] = [];
        await evaluate(sub, folder, full, { name, key, url: url.href }, {
          profile, reportPath, onResult({ index, status }) { scores[arm][index] = status; },
        });
        results[arm] = JSON.parse(await readFile(reportPath, "utf8"));
        if (arm === "jiuwen") results.ranking = JSON.parse(await readFile(process.env.JIUWEN_HISTORY_COUNTS, "utf8"));
      });
      if (!results[arm]) throw new Error("Missing evaluation result");
    }
    const paired = { both: 0, nativeOnly: 0, jiuwenOnly: 0, neither: 0, ungraded: 0 };
    scores.native.forEach((value, i) => {
      const other = scores.jiuwen[i];
      if ([value, other].some(v => !["correct", "incorrect"].includes(v))) paired.ungraded++;
      else if (value === "correct") paired[other === "correct" ? "both" : "nativeOnly"]++;
      else paired[other === "correct" ? "jiuwenOnly" : "neither"]++;
    });
    const output = JSON.stringify({ ...results, paired }, null, 2);
    await writeFile(process.env.LONG_HISTORY_REPORT || "long-history.json", output + "\n");
    console.log(output);
  } catch {
    throw new Error("Paired evaluation failed. Check pinned inputs and provider setup.");
  } finally { delete process.env.JIUWEN_HISTORY_COUNTS; }
});
