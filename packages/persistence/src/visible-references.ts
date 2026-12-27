const words = new Intl.Segmenter("und", { granularity: "word" });
const shortLength = 8;

// Build display aliases from actual deliveries and receipts only. Keep
// collisions ambiguous even if one of the values appears in user input.
export function visibleReferences(text: string, input: string, refs: Set<string>, previous?: string) {
  if (!refs.size) return text;
  const aliases = new Map<string, Set<string>>();
  let longest = 0;
  for (const id of refs) {
    longest = Math.max(longest, id.length);
    const key = id.slice(0, shortLength).toLowerCase();
    if (!aliases.has(key)) aliases.set(key, new Set());
    aliases.get(key)!.add(id.toLowerCase());
  }
  const owner = input.toLowerCase();
  const source = (previous?.slice(-longest - 1) ?? "") + text;
  const segments = words.segment(source);
  let result = "", start = 0;
  for (const {index, segment, isWordLike} of segments) {
    if (!isWordLike || index < start) continue;
    const token = segment.toLowerCase();
    const ids = aliases.get(token.slice(0, shortLength));
    if (!ids) continue;
    const fragment = source.slice(index, index + longest).toLowerCase();
    const id = [...ids].find(value => fragment.startsWith(value));
    // Withhold a split receipt before its continuation reaches the UI.
    if (previous !== undefined && !id && ids.size === 1 && [...ids][0].startsWith(fragment) && !owner.includes(fragment)) return "";
    const value = id ?? token;
    if (!id && (ids.size !== 1 || token.length !== shortLength ||
        source[index - 1] === "-" || source[index + token.length] === "-")) continue;
    const after = index + value.length;
    if (owner.includes(value) || (after < source.length && segments.containing(after)?.index !== after)) continue;
    if (previous !== undefined) return "";
    result += source.slice(start, index) + "…";
    start = after;
  }
  return start ? result + source.slice(start) : text;
}
