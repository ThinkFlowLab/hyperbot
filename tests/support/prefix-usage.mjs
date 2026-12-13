import assert from "node:assert/strict";

export function prefixUsage(turns) {
  assert.equal(turns.length, 3);
  function usage(rows) {
    let input = 0, cached = 0, output = 0;
    for (const { calls, measuredCalls, inputTokens, cachedInputTokens, outputTokens } of rows) {
      assert(calls === 1 && measuredCalls === 1, "Expected a single measured call per turn");
      assert([inputTokens, cachedInputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)
        && inputTokens > 0 && cachedInputTokens <= inputTokens, "Incomplete cache data");
      input += inputTokens;
      cached += cachedInputTokens;
      output += outputTokens;
    }
    return { input, cached, output, weightedTenths: 10 * (input - cached) + cached + 30 * output };
  }
  return { final: usage(turns.slice(-1)), full: usage(turns) };
}
