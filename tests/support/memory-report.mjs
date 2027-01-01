import { appendFile, writeFile } from "node:fs/promises";
import { WorkerInterrupted } from "../../packages/core/dist/index.js";

export const expectedMemoryChecks = env => env.BENCH_MODE === "sample" ? 72 : 115;

// Never serialize a thrown message, prompt, statement, or raw provider response.
export async function memoryStep(group, first, count, operation, progress, env = process.env) {
  try {
    return await operation();
  } catch (error) {
    const reason = error instanceof WorkerInterrupted && ["worker_timeout", "worker_disconnected"].includes(error.code)
      ? error.code : error?.name === "TimeoutError" ? "deadline" : "execution_error";
    const interruption = { group, first, count, reason };
    const { stats, failures, emptyBatches, recallMisses } = progress;
    const evaluated = Object.values(stats).reduce((n, row) => n + row.total, 0);
    const expected = expectedMemoryChecks(env);
    const report = { complete: false, evaluated, expected, stats, failures, emptyBatches, recallMisses, interruption };
    const summary = `Synthetic memory incomplete at ${group} case ${first} (${reason}). Evaluated ${evaluated} of ${expected}. No score.`;
    if (env.MEMORY_REPORT) await writeFile(env.MEMORY_REPORT, JSON.stringify(report, null, 2));
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, "\n## " + summary + "\n");
    throw new Error(summary);
  }
}
