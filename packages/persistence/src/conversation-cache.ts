import type { CacheCoverage, ConversationCache, ModelCallPurpose } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

type Receipt = {
  specialist: number;
  model: string | null;
  purpose: ModelCallPurpose;
  input: number | null;
  cached: number | null;
  system: string | null;
  tools: string | null;
};

function empty(): CacheCoverage {
  return { calls: 0, measuredCalls: 0, measuredInputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, hitRatio: null };
}

function add(bucket: CacheCoverage, row: Receipt) {
  bucket.calls++;
  if (row.cached === null || row.input === null) return;
  bucket.measuredCalls++;
  bucket.measuredInputTokens += row.input;
  bucket.cachedInputTokens += row.cached;
  bucket.uncachedInputTokens += row.input - row.cached;
  if (bucket.measuredInputTokens) bucket.hitRatio = bucket.cachedInputTokens / bucket.measuredInputTokens;
}

// Reuse the owner's visibility predicate, UTC interval and application binding.
export function conversationCache(db: Sqlite, scope: string, params: (string | number | null)[]): ConversationCache {
  const rows = db.prepare(`SELECT st.child_id IS NOT NULL AS specialist, c.model_id AS model, c.purpose,
    json_extract(c.usage, '$.input_tokens') AS input, json_extract(c.usage, '$.cached_input_tokens') AS cached,
    json_extract(c.usage, '$.prefix.system') AS system, json_extract(c.usage, '$.prefix.tools') AS tools
    ${scope} AND c.denied = 0 ORDER BY c.started_at, c.rowid`).iterate(...params);
  const changes = { model: 0, tools: 0, system: 0, compactions: 0 };
  const main = empty();
  const buckets = new Map<string, ConversationCache["byModelPurpose"][number]>();
  let last: Receipt | undefined;
  for (const row of rows as Iterable<Receipt>) {
    const { model, purpose } = row;
    const key = JSON.stringify([model, purpose]);
    const bucket = buckets.get(key) ?? { ...empty(), model, purpose };
    add(bucket, row);
    buckets.set(key, bucket);
    // Specialists have their own prompts and tool sets outside the main sequence.
    if (row.specialist) continue;
    if (purpose === "context_compaction") changes.compactions++;
    if (purpose !== "agent") continue;
    add(main, row);
    if (last && last.model !== model) changes.model++;
    if (last?.tools && row.tools && last.tools !== row.tools) changes.tools++;
    if (last?.system && row.system && last.system !== row.system) changes.system++;
    last = row;
  }
  return { ...main, changes, byModelPurpose: [...buckets.values()] };
}
