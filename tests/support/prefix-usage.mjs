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

// Compare equal numbers of warmed turns, weighting each by its real input size.
export function warmCacheRates(rows) {
  function rate(enabled) {
    const group = rows.filter(r => r.enabled === enabled);
    assert.deepEqual(group.map(r => r.pair).sort(), [0, 1], "Expected both comparison orders");
    let cached = 0, input = 0;
    for (const { final } of group) {
      assert(final.input > 0 && final.cached >= 0 && final.cached <= final.input, "Invalid warmed usage");
      cached += final.cached;
      input += final.input;
    }
    return cached / input;
  }
  const baseline = rate(0);
  const current = rate(1);
  return { baseline, current, retained: current > 0 && current >= 0.95 * baseline };
}

// Keep provider text, table contents and run IDs out of public CI diagnostics.
export function historyDelivery(result, pair, enabled, turn, calls, relay) {
  const reason = /^(?:output_truncated|model_(?:http_(?:401|402|403|429|5xx)|context_overflow|timeout|transport))$/
    .test(result.lastModelFailure) ? result.lastModelFailure : "unclassified";
  const source = ["extra-request", "limit", "auth", "upstream"].includes(relay) ? " relay=" + relay : "";
  return `pair=${pair} layout=${enabled ? "split" : "inline"} turn=${turn} calls=${calls} failure=${reason}` + source;
}
