import type { ToolDefinition } from "@hyperbot/contracts";

export function actionTools(toolkit: string): ToolDefinition[] {
  return [
    { name: "find_" + toolkit + "_tools", version: "1", effect: "read",
      description: `Search connected ${toolkit} actions by keywords. Use an exact slug to get its input schema before calling use_${toolkit}_tool. Prefer directly available tools.`,
      parameters: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 256 } },
        required: ["query"], additionalProperties: false } },
    { name: "use_" + toolkit + "_tool", version: "1", effect: "write",
      description: `First fetch the exact action schema using find_${toolkit}_tools. Request approval with the returned slug and matching arguments.`,
      parameters: { type: "object", properties: { slug: { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,255}$" },
        arguments: { type: "object" } }, required: ["slug", "arguments"], additionalProperties: false } },
  ];
}

export function matchTools(slugs: string[], query: string) {
  const pattern = query.trim().toUpperCase();
  if (slugs.includes(pattern)) return [pattern];
  const words = pattern.split(/[^A-Z0-9]+/).filter(Boolean);
  return slugs.filter(slug => words.every(word => slug.includes(word))).slice(0, 20);
}
