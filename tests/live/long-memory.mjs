import test from "node:test";
import { deepSeekSettings } from "../support/live-dependencies.mjs";
import { evaluate } from "../support/long-memory.mjs";

test("LongMemEval_S private history with DeepSeek Flash", async t => {
  const { model: name, key, url } = deepSeekSettings();
  delete process.env.LLMBOTS_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    if (await evaluate(t, process.argv[2], process.argv[3] === "full" || process.env.BENCH_MODE === "weekly", { name, key, url: url.href })) return;
  } catch {
    // Do not surface exceptions containing provider responses or private transcripts.
    throw new Error("LongMemEval setup or execution failed");
  }
  throw new Error("LongMemEval gate failed. Inspect aggregate counts.");
});
