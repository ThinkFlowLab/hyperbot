import { toolServices, type ScopedToolProvider } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

type Step = { name: string; args: Record<string, unknown>; bind?: string; select?: string[] };

// The interpreter accepts only bounded data and a read capability. It has no
// general-purpose code evaluation, loops, filesystem or network primitives.
export function readProgramPlugin(allowed: readonly string[]): HyperbotPlugin {
  const names = [...new Set(allowed)];
  if (!names.length || names.length > 32 || JSON.stringify(names).length > 512 || names.some(name => !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name))) {
    throw new Error("Expected 1–32 read tool names");
  }
  const provider: ScopedToolProvider = {
    definitions(scope) {
      if (scope.hostExecution || scope.triggerSource || scope.groupId || !scope.conversationId) return [];
      return [{ binding: JSON.stringify(names), definition: {
        name: "run_read_program", version: "1", effect: "read",
        description: "Run up to eight granted reads. Each step can bind the previous value to an argument and select a JSON path from its result. Only the last value is returned.",
        parameters: { type: "object", required: ["steps"], additionalProperties: false, properties: {
          steps: { type: "array", minItems: 1, maxItems: 8, items: {
            type: "object", required: ["name", "args"], additionalProperties: false, properties: {
              name: { type: "string", enum: names }, args: { type: "object" },
              bind: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_]{0,63}$" },
              select: { type: "array", maxItems: 8, items: { type: "string", maxLength: 64 } },
            },
          } },
        } },
      } }];
    },
    async execute(_tool, args) {
      return { content: "", async readProgram(read) {
        let value: unknown;
        for (const step of args.steps as Step[]) {
          if (step.bind && value === undefined) throw new Error("No previous value");
          const data = step.bind ? { ...step.args, [step.bind]: value } : step.args;
          const text = await read(step.name, data);
          value = step.select ? JSON.parse(text) : text;
          for (const key of step.select ?? []) {
            if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) throw new Error("Missing result field");
            value = (value as Record<string, unknown>)[key];
          }
        }
        return typeof value === "string" ? value : JSON.stringify(value);
      } };
    },
  };
  return { id: "read-program", version: "1", contributes: [toolServices.scoped],
    activate(host) { host.contribute(toolServices.scoped, provider); } };
}
