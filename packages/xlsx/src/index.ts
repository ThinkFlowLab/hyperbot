import { documentToolScope, runHookServices, ToolNotDispatched, toolServices, type ToolProvider } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import { skillSources } from "@hyperbot/skills";
import writeExcelFile, { type Row } from "write-excel-file/node";

const toolName = "generate_xlsx";
const definition = {
  name: toolName, version: "1", effect: "write",
  description: "Create an editable Excel workbook (.xlsx) and attach it for download after approval. Supply rows starting at A1, with text, numbers, booleans or null for blank cells. Set header to style and freeze the first row. Strings are literal text, including formulas. Wait for success before reporting delivery.",
  parameters: {
    type: "object", additionalProperties: false, required: ["filename", "sheets"],
    properties: {
      filename: { type: "string", minLength: 6, maxLength: 96, pattern: "^[^/\\\\]+\\.[xX][lL][sS][xX]$" },
      sheets: { type: "array", minItems: 1, maxItems: 12, items: {
        type: "object", additionalProperties: false, required: ["name", "rows"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 31 },
          header: { type: "boolean" },
          rows: { type: "array", minItems: 1, maxItems: 2000, items: {
            type: "array", maxItems: 128, items: {
              anyOf: [{ type: "string", maxLength: 32767 }, { type: "number" }, { type: "boolean" }, { type: "null" }],
            },
          } },
        },
      } },
    },
  },
} as const;

type Cell = string | number | boolean | null;
type Sheet = { name: string; header?: boolean; rows: Cell[][] };
const invalidText = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/;

function workbook({ filename, sheets }: { filename: string; sheets: Sheet[] }) {
  if (filename.trim() !== filename || !filename.isWellFormed() || !/^[^/\\:*?"<>|\x00-\x1f\x7f]+\.xlsx$/i.test(filename)) {
    throw new ToolNotDispatched("Use a plain .xlsx filename without a directory.");
  }
  const names = new Set<string>();
  let cells = 0;
  let characters = 0;
  return sheets.map(({ name, rows, header }) => {
    const key = name.toUpperCase();
    if (!name.trim() || name.length > 31 || /[\x00-\x1f\\/?*\[\]:]|^'|'$/.test(name)
      || invalidText.test(name) || !name.isWellFormed() || key === "HISTORY" || names.has(key)) {
      throw new ToolNotDispatched("Use unique, valid Excel sheet names of at most 31 characters.");
    }
    names.add(key);
    const widths: number[] = [];
    const data: Row[] = rows.map((row, i) => row.map((value, j) => {
      if (++cells > 20000) throw new ToolNotDispatched("Limit the workbook to 20,000 cells.");
      if (value === null) return null;
      if (typeof value === "string" ? value.length > 32767 || invalidText.test(value) || !value.isWellFormed()
        : typeof value !== "boolean" && !Number.isFinite(value)) {
        throw new ToolNotDispatched("Use plain text, numbers, booleans or null in cells.");
      }
      characters += String(value).length;
      if (characters > 1_000_000) throw new ToolNotDispatched("Limit the workbook to one million characters.");
      const width = String(value).replace(/[^\x00-\x7f]/gu, "xx").length;
      widths[j] = Math.min(54, Math.max(widths[j] ?? 10, width + 3));
      const style = header && i === 0
        ? { fontWeight: "bold" as const, backgroundColor: "#184566", textColor: "#FFFFFF" }
        : { backgroundColor: i % 2 ? "#EEF5FA" : "#FFFFFF" };
      return { value, wrap: true, ...style };
    }));
    if (!widths.length) throw new ToolNotDispatched("Include data in each sheet.");
    const columns = Array.from({ length: widths.length }, (_, j) => ({ width: widths[j] ?? 10 }));
    const filter = header && rows.length > 1 && rows[0].length === columns.length;
    return { sheet: name, data, columns, stickyRowsCount: header ? 1 : 0,
      autoFilter: filter ? { from: { row: 1, column: 1 }, to: { row: rows.length, column: columns.length } } : false };
  });
}

export function xlsxPlugin(): HyperbotPlugin {
  return {
    id: "xlsx", version: "1", requires: [persistenceServices.store],
    contributes: [toolServices.registered, skillSources, runHookServices.policies],
    activate(host) {
      const store = host.require(persistenceServices.store);
      host.contribute(skillSources, scope => {
        if (!documentToolScope(scope) || !(scope.hostToolGrants ?? store.tools.enabled(scope.botId)).has(toolName)) return [];
        return [{ name: "xlsx", file: new URL("../skills/SKILL.md", import.meta.url), grants: [{
          botId: scope.botId, userId: scope.userId, applicationId: scope.appId ?? undefined,
          groupId: scope.groupId ?? undefined, automationSource: scope.triggerSource ?? undefined,
        }] }];
      });
      host.contribute(runHookServices.policies, (_scope, names) => names.includes(toolName)
        ? { guidance: ["For a downloadable Excel workbook use generate_xlsx directly with the supplied data. Read the xlsx skill when needed."] }
        : undefined);
      const provider: ToolProvider = {
        implementation: { id: "xlsx-writer", version: "1" },
        definitions: () => [definition],
        available: (_name, scope) => documentToolScope(scope),
        async execute(_name, input, { signal }) {
          signal.throwIfAborted();
          const book = input as { filename: string; sheets: Sheet[] };
          const sheets = workbook(book);
          let bytes: Buffer;
          try {
            bytes = await writeExcelFile(sheets).toBuffer();
          } catch {
            throw new ToolNotDispatched("Excel workbook generation failed. No file was attached.");
          }
          signal.throwIfAborted();
          return { content: `Created and attached ${book.filename} with ${sheets.length} ${sheets.length === 1 ? "worksheet" : "worksheets"}.`,
            artifact: { name: book.filename, mediaType: "application/octet-stream", bytes } };
        },
      };
      host.contribute(toolServices.registered, provider);
    },
  };
}
