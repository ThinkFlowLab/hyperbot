import test from "node:test";
import { evaluate } from "../support/long-memory.mjs";

test("LongMemEval_S private history with DeepSeek Flash", async t => {
  const key = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    if (await evaluate(t, process.argv[2], process.argv[3] === "full", key)) return;
  } catch {
    // Do not surface exceptions containing provider responses or private transcripts.
    throw new Error("LongMemEval setup or execution failed");
  }
  throw new Error("LongMemEval gate failed. Inspect aggregate counts.");
});
