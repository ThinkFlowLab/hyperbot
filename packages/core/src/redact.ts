/** Build once per credential scope. Replacements never become candidates in a second pass. */
export function secretRedactor(values: readonly string[]): (text: string) => string {
  const forms = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    forms.add(value);
    forms.add(JSON.stringify(value).slice(1, -1));
  }
  if (!forms.size) return text => text;
  const patterns = [...forms].sort((a, b) => b.length - a.length).map(value => {
    const literal = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return value.length < 5 ? "(?<![\\p{L}\\p{N}_])" + literal + "(?![\\p{L}\\p{N}_])" : literal;
  });
  const matches = new RegExp(patterns.join("|"), "gu");
  return text => text.replace(matches, "[redacted]");
}
