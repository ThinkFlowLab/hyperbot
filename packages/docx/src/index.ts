import { documentToolScope, runHookServices, ToolNotDispatched, toolServices, type ToolProvider } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import { skillSources } from "@hyperbot/skills";
import { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";

const toolName = "generate_docx";
const textTypes = ["paragraph", "heading", "subheading", "bullet"] as const;
const definition = {
  name: toolName, version: "1", effect: "write",
  description: "Create an editable Word document (.docx) and attach it for download after approval. Supply the actual content in order. Use plain text blocks and rectangular tables with a header row. Wait for tool success before reporting delivery.",
  parameters: {
    type: "object", additionalProperties: false, required: ["filename", "blocks"],
    properties: {
      filename: { type: "string", minLength: 6, maxLength: 96, pattern: "^[^/\\\\]+\\.[dD][oO][cC][xX]$" },
      title: { type: "string", minLength: 1, maxLength: 200 },
      blocks: { type: "array", minItems: 1, maxItems: 300, items: { anyOf: [
        { type: "object", additionalProperties: false, required: ["type", "text"], properties: {
          type: { type: "string", enum: textTypes },
          text: { type: "string", minLength: 1, maxLength: 8000 },
        } },
        { type: "object", additionalProperties: false, required: ["type", "rows"], properties: {
          type: { type: "string", enum: ["table"] },
          rows: { type: "array", minItems: 1, maxItems: 200, items: {
            type: "array", minItems: 1, maxItems: 10, items: { type: "string", maxLength: 2000 },
          } },
        } },
      ] } },
    },
  },
} as const;

type Block = { type: typeof textTypes[number]; text: string } | { type: "table"; rows: string[][] };
type Manuscript = { filename: string; title?: string; blocks: Block[] };

function document({ filename, title, blocks }: Manuscript) {
  if (filename.trim() !== filename || !filename.isWellFormed() || !/^[^/\\:*?"<>|\x00-\x1f\x7f]+\.docx$/i.test(filename)) {
    throw new ToolNotDispatched("Use a plain .docx filename without a directory.");
  }
  let characters = 0, cells = 0;
  function runs(text: string, header = false, inTable = false) {
    if (!text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(text) || (!inTable && !text.trim())) {
      throw new ToolNotDispatched("Use valid, non-empty text in Word paragraphs.");
    }
    characters += text.length;
    if (characters > 100_000) throw new ToolNotDispatched("Limit the document to 100,000 characters.");
    return text.split(/\r\n?|\n/).map((line, i) => new TextRun({
      text: line, ...(i && { break: 1 }), ...(header && { color: "FFFFFF", bold: true }),
    }));
  }
  const children: (Paragraph | Table)[] = [];
  if (title !== undefined) children.push(new Paragraph({ heading: HeadingLevel.TITLE, children: runs(title) }));
  for (const block of blocks) {
    if (block.type !== "table") {
      const heading = block.type === "heading" ? HeadingLevel.HEADING_1
        : block.type === "subheading" ? HeadingLevel.HEADING_2 : undefined;
      children.push(new Paragraph({ children: runs(block.text), heading,
        ...(block.type === "bullet" && { bullet: { level: 0 } }) }));
      continue;
    }
    const columns = block.rows[0].length;
    if (block.rows.some(row => row.length !== columns)) throw new ToolNotDispatched("Use equal column counts in each table.");
    cells += columns * block.rows.length;
    if (cells > 2000) throw new ToolNotDispatched("Limit the document to 2,000 table cells.");
    children.push(new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      margins: { top: 80, bottom: 80, left: 110, right: 110 },
      rows: block.rows.map((row, i) => new TableRow({
        tableHeader: i === 0,
        children: row.map(value => new TableCell({
          shading: { fill: i === 0 ? "184566" : i % 2 ? "EEF5FA" : "FFFFFF" },
          children: [new Paragraph({ spacing: { after: 0 }, children: runs(value, i === 0, true) })],
        })),
      })),
    }));
  }
  const heading = (size: number, color: string) => ({
    run: { size, color, bold: true }, paragraph: { keepNext: true, spacing: { before: 240, after: 140 } },
  });
  return new Document({
    creator: "Hyperbot",
    styles: { default: {
      document: { run: { font: { ascii: "Calibri", hAnsi: "Calibri", eastAsia: "Microsoft YaHei" }, size: 22, color: "213040" },
        paragraph: { spacing: { line: 320, after: 140 } } },
      title: heading(42, "000000"), heading1: heading(30, "184566"), heading2: heading(25, "236466"),
    } },
    sections: [{ properties: { page: { margin: { top: 1300, bottom: 1300, left: 1300, right: 1300 } } }, children }],
  });
}

export function docxPlugin(): HyperbotPlugin {
  return {
    id: "docx", version: "1", requires: [persistenceServices.store],
    contributes: [toolServices.registered, skillSources, runHookServices.policies],
    activate(host) {
      const store = host.require(persistenceServices.store);
      host.contribute(skillSources, scope => {
        if (!documentToolScope(scope) || !(scope.hostToolGrants ?? store.tools.enabled(scope.botId)).has(toolName)) return [];
        return [{ name: "docx", file: new URL("../skills/SKILL.md", import.meta.url), grants: [{
          botId: scope.botId, userId: scope.userId, applicationId: scope.appId ?? undefined,
          groupId: scope.groupId ?? undefined, automationSource: scope.triggerSource ?? undefined,
        }] }];
      });
      host.contribute(runHookServices.policies, (_scope, names) => names.includes(toolName)
        ? { guidance: ["For a downloadable Word document use generate_docx. Read the docx skill when needed."] }
        : undefined);
      const provider: ToolProvider = {
        implementation: { id: "docx-writer", version: "1" },
        definitions: () => [definition],
        available: (_name, scope) => documentToolScope(scope),
        async execute(_name, input, { signal }) {
          signal.throwIfAborted();
          const source = input as Manuscript;
          const doc = document(source);
          let bytes: Buffer;
          try {
            bytes = await Packer.toBuffer(doc);
          } catch {
            throw new ToolNotDispatched("Word document generation failed. No file was attached.");
          }
          signal.throwIfAborted();
          return { content: `Created and attached ${source.filename}.`,
            artifact: { name: source.filename, mediaType: "application/octet-stream", bytes } };
        },
      };
      host.contribute(toolServices.registered, provider);
    },
  };
}
