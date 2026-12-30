import type { ToolDefinition } from "@hyperbot/contracts";

export function actionTools(toolkit: string): ToolDefinition[] {
  const parameters = { type: "object", properties: { slug: { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,255}$" },
    arguments: { type: "object" } }, required: ["slug", "arguments"], additionalProperties: false };
  return [
    { name: "find_" + toolkit + "_tools", version: "1", effect: "read",
      description: `Search the full connected ${toolkit} catalog before reporting a missing capability. Use short English keywords or "*" to browse by page. Fetch an exact slug for its schema. Use the tool named in callDirectly with its own inputs, or pass slug and arguments to the tool named in callWith.`,
      parameters: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 256 },
        page: { type: "integer", minimum: 1, description: "Page for * listings, starting at 1." } },
        required: ["query"], additionalProperties: false } },
    { name: "use_" + toolkit + "_tool", version: "1", effect: "write",
      description: `First fetch the exact action schema using find_${toolkit}_tools. Request approval with the returned slug and matching arguments.`,
      parameters },
    { name: "read_" + toolkit + "_tool", version: "1", effect: "read",
      description: `Run a verified read returned by find_${toolkit}_tools with its exact slug and arguments. Look up each exact slug before use. For lists, request small pages and only the fields needed. Follow pagination and fetch details when results contain only IDs. Writes require approval via use_${toolkit}_tool.`,
      parameters },
  ];
}

const filler = new Set("A AN THE TO FROM OF AT IN ON WITH BY FOR OR AND".split(" "));
const verbs = new Set("GET LIST CREATE DELETE UPDATE REMOVE SEND SEARCH".split(" "));
const aliases = new Map(Object.entries({
  REPO: "REPOSITORY", REPOS: "REPOSITORY", REPOSITORIES: "REPOSITORY", BRANCHES: "BRANCH",
  READ: "GET", FETCH: "GET", POST: "CREATE", PR: "PULL", PRS: "PULL",
}));

function terms(value: string) {
  return new Set(value.split(/[^A-Z0-9]+/).filter(word => word && !filler.has(word))
    .map(word => aliases.get(word) ?? (word.length > 3 && !word.endsWith("SS") ? word.replace(/S$/, "") : word)));
}

export function matchTools(slugs: string[], query: string, toolkit: string) {
  const pattern = query.trim().toUpperCase();
  if (slugs.includes(pattern)) return { matches: [pattern], exact: true };
  const prefix = toolkit.toUpperCase();
  const words = terms(pattern);
  for (const word of terms(prefix)) words.delete(word);
  if (toolkit === "github" && words.has("REPOSITORY") && words.delete("MY")) words.add("AUTHENTICATED");
  const subjects = [...words].filter(word => !verbs.has(word));
  const ranked = [];
  for (const slug of slugs) {
    const tokens = terms(slug.slice(prefix.length + 1));
    const hits = subjects.filter(word => tokens.has(word));
    // A generic verb on its own should never drown out a requested subject.
    if (subjects.length && !hits.length) continue;
    const matched = [...words].filter(word => tokens.has(word)).length;
    if (!matched) continue;
    const score = hits.length * 4 + matched + (hits.includes("COMMIT") && words.has("HISTORY") ? 2 : 0);
    ranked.push({ slug, score, complete: matched === words.size });
  }
  ranked.sort((a, b) => b.score - a.score);
  const matches = ranked.slice(0, 20).map(item => item.slug);
  // A guessed slug or a partial natural-language hit is only a suggestion.
  const exact = matches.length === 1 && !pattern.includes("_") && !!ranked[0]?.complete;
  return { matches, exact };
}
