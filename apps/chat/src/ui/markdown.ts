// Assistant text is escaped by default. Only delimited formulas go through
// KaTeX's untrusted MathML renderer. Code and human messages stay literal.
import katex from "katex";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char]!);
}

const LINK_ATTRS = 'target="_blank" rel="noopener noreferrer"';
const MAX_INLINE_DEPTH = 6;

/** Returns the URL when it is an absolute http(s) URL, otherwise undefined. */
export function safeHref(raw: string): string | undefined {
  const value = raw.trim();
  if (!/^https?:\/\//i.test(value)) return undefined;
  // Control characters, whitespace, quotes and angle brackets never appear in a safe target.
  if (/[\u0000-\u0020\u007f"'<>\x60]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return value;
}

function anchor(href: string, label: string): string {
  return '<a href="' + escapeHtml(href) + '" ' + LINK_ATTRS + ">" + label + "</a>";
}

function findClosing(text: string, marker: string, from: number): number {
  let index = text.indexOf(marker, from);
  while (index !== -1 && text[index - 1] === "\\") index = text.indexOf(marker, index + 1);
  return index;
}

function emphasis(text: string, depth: number, marker: string, tag: "strong" | "em"): string | undefined {
  const start = marker.length;
  if (text.length <= start * 2 || /\s/.test(text[start]!)) return undefined;
  const close = findClosing(text, marker, start + 1);
  if (close === -1 || close === start || /\s/.test(text[close - 1]!)) return undefined;
  const inner = text.slice(start, close);
  return "<" + tag + ">" + renderInline(inner, depth + 1) + "</" + tag + ">" + renderInline(text.slice(close + marker.length), depth);
}

/** Finds the ")" that closes a link destination starting at "from", honouring balanced parentheses. */
function linkEnd(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\") { i++; continue; }
    if (/\s/.test(char)) return -1;
    if (char === "(") depth++;
    if (char === ")") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

function trimBareUrl(url: string): string {
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last === undefined) break;
    if (".,;:!?".includes(last) || last === "'" || last === '"') { end--; continue; }
    if (last === ")") {
      const slice = url.slice(0, end);
      const opens = (slice.match(/\(/g) ?? []).length;
      const closes = (slice.match(/\)/g) ?? []).length;
      if (closes > opens) { end--; continue; }
    }
    break;
  }
  return url.slice(0, end);
}

const maxMathLength = 4096;

function mathAt(text: string, start: number, block = false) {
  const pair = text.slice(start, start + 2);
  const close = pair === "\\(" ? "\\)" : block && pair === "\\[" ? "\\]" : pair === "$$" ? "$$"
    : text[start] === "$" && text[start - 1] !== "$" ? "$" : undefined;
  if (!close) return;
  const from = start + close.length;
  if (close === "$" && /\s/.test(text[from] ?? "")) return;
  const end = findClosing(text.slice(0, from + maxMathLength + close.length), close, from);
  if (end <= from) return;
  const expression = text.slice(from, end);
  // Prices must not consume the next price, a code span or a neighboring table cell.
  if (close === "$" && (/\s/.test(text[end - 1]!) || /[0-9$]/.test(text[end + 1] ?? "")
    || expression.includes("\x60") || /^\d[\d,.]*\s*\|$/.test(expression))) return;
  return { expression, end: end + close.length, display: close === "$$" || close === "\\]" };
}

function formula(expression: string, displayMode: boolean, source: string): string {
  try {
    const math = katex.renderToString(expression, {
      output: "mathml", displayMode, trust: false, throwOnError: true, strict: "ignore",
      maxExpand: 200, maxSize: 10,
    });
    return '<span class="' + (displayMode ? "md-equation" : "md-math") + '">' + math + "</span>";
  } catch {
    return escapeHtml(source);
  }
}

export function renderInline(text: string, depth = 0): string {
  let out = "";
  let i = 0;
  const push = (value: string) => { out += escapeHtml(value); };
  while (i < text.length) {
    const char = text[i]!;
    if (char === "$" || char === "\\") {
      const match = mathAt(text, i);
      if (match) {
        out += formula(match.expression, match.display, text.slice(i, match.end));
        i = match.end;
        continue;
      }
    }
    if (char === "\\" && i + 1 < text.length && /[\\!$\x60*_{}\[\]()#+\-.|<>~]/.test(text[i + 1]!)) {
      push(text[i + 1]!);
      i += 2;
      continue;
    }
    if (char === "\x60") {
      const run = /^\x60+/.exec(text.slice(i))![0];
      const close = text.indexOf(run, i + run.length);
      if (close !== -1 && text[close + run.length] !== "\x60") {
        let code = text.slice(i + run.length, close).replace(/\n/g, " ");
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
        out += "<code>" + escapeHtml(code) + "</code>";
        i = close + run.length;
        continue;
      }
      push(run);
      i += run.length;
      continue;
    }
    if (depth < MAX_INLINE_DEPTH && (char === "[" || (char === "!" && text[i + 1] === "["))) {
      const image = char === "!";
      const labelStart = i + (image ? 2 : 1);
      const labelEnd = findClosing(text, "]", labelStart);
      if (labelEnd !== -1 && text[labelEnd + 1] === "(") {
        const end = linkEnd(text, labelEnd + 2);
        if (end !== -1) {
          let target = text.slice(labelEnd + 2, end);
          if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
          const label = text.slice(labelStart, labelEnd);
          const href = safeHref(target.replace(/\\(.)/g, "$1"));
          if (href) {
            const body = image ? escapeHtml(label) : (label ? renderInline(label, depth + 1) : escapeHtml(href));
            out += anchor(href, body);
          } else {
            // Unsafe or unsupported target: keep the source visible as inert text.
            push(text.slice(i, end + 1));
          }
          i = end + 1;
          continue;
        }
      }
    }
    if (char === "<") {
      const auto = /^<(https?:\/\/[^<>\s]+)>/i.exec(text.slice(i));
      if (auto) {
        const href = safeHref(auto[1]!);
        if (href) {
          out += anchor(href, escapeHtml(href));
          i += auto[0].length;
          continue;
        }
      }
    }
    if ((char === "h" || char === "H") && /^https?:\/\//i.test(text.slice(i, i + 8))
      && (i === 0 || !/[\w/@.\-]/.test(text[i - 1]!))) {
      const match = /^https?:\/\/[^\s<>"'\x60]+/i.exec(text.slice(i))?.[0] ?? "";
      const bare = trimBareUrl(match);
      const href = safeHref(bare);
      if (href) {
        out += anchor(href, escapeHtml(bare));
        i += bare.length;
        continue;
      }
    }
    if (depth < MAX_INLINE_DEPTH && (char === "*" || char === "_" || char === "~")) {
      const prev = text[i - 1];
      const intraword = char === "_" && prev !== undefined && /[\p{L}\p{N}]/u.test(prev);
      if (!intraword) {
        if (char === "~") {
          if (text[i + 1] === "~") {
            const close = findClosing(text, "~~", i + 2);
            if (close > i + 2) {
              out += "<del>" + renderInline(text.slice(i + 2, close), depth + 1) + "</del>";
              i = close + 2;
              continue;
            }
          }
        } else {
          const double = text[i + 1] === char;
          if (double) {
            const rendered = emphasis(text.slice(i), depth, char + char, "strong");
            if (rendered !== undefined) { out += rendered; break; }
          }
          const rendered = emphasis(text.slice(i), depth, char, "em");
          if (rendered !== undefined) { out += rendered; break; }
        }
      }
    }
    push(char);
    i++;
  }
  return out;
}

type Align = "left" | "center" | "right" | undefined;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let inCode = false;
  for (let i = 0; i < row.length; i++) {
    const char = row[i]!;
    if (!inCode && (char === "$" || char === "\\")) {
      const match = mathAt(row, i);
      if (match) {
        cell += row.slice(i, match.end);
        i = match.end - 1;
        continue;
      }
    }
    if (char === "\\" && row[i + 1] === "$") { cell += "\\$"; i++; continue; }
    if (char === "\\" && row[i + 1] === "|") { cell += "|"; i++; continue; }
    if (char === "\x60") inCode = !inCode;
    if (char === "|" && !inCode) { cells.push(cell.trim()); cell = ""; continue; }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function tableAlignments(line: string): Align[] | undefined {
  if (!line.includes("|") && !/^\s*:?-+:?\s*$/.test(line)) return undefined;
  const cells = splitRow(line);
  if (!cells.length || !cells.every((cell) => /^:?-+:?$/.test(cell))) return undefined;
  return cells.map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    return left && right ? "center" : right ? "right" : left ? "left" : undefined;
  });
}

const FENCE = /^ {0,3}(\x60{3,}|~{3,})\s*([^\s\x60]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const QUOTE = /^ {0,3}>/;
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:( +)(.*))?$/;

function isTableStart(lines: string[], index: number): boolean {
  const line = lines[index]!;
  const next = lines[index + 1];
  if (next === undefined || !line.includes("|")) return false;
  const aligns = tableAlignments(next);
  return aligns !== undefined && splitRow(line).length === aligns.length;
}

function equationStart(line: string) {
  return /^ {0,3}(?:\$\$|\\\[)/.test(line);
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index]!;
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || LIST_ITEM.test(line)
    || equationStart(line) || isTableStart(lines, index);
}

function renderBlocks(lines: string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const language = fence[2] ?? "";
      const indent = line.length - line.trimStart().length;
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const current = lines[i]!;
        const close = current.trim();
        if (close.length >= marker.length && [...close].every((c) => c === marker[0])) { i++; break; }
        body.push(current.startsWith(" ".repeat(indent)) ? current.slice(indent) : current.replace(/^ {0,3}/, ""));
        i++;
      }
      const langClass = /^[\w+#.\-]{1,32}$/.test(language) ? ' class="language-' + escapeHtml(language) + '"' : "";
      const langAttr = langClass ? ' data-language="' + escapeHtml(language) + '"' : "";
      // The header holds the language label and a Copy button (issue #367); it sits outside <pre><code>,
      // so the code text itself stays exact.
      const langLabel = langClass ? '<span class="md-code-lang">' + escapeHtml(language) + "</span>" : "";
      out.push('<div class="md-code-block"' + langAttr + '><div class="md-code-header">' + langLabel
        + '<button class="copy-code" type="button" data-cmd="copy-code" aria-label="Copy code">Copy</button></div>'
        + "<pre><code" + langClass + ">"
        + escapeHtml(body.join("\n")) + (body.length ? "\n" : "") + "</code></pre></div>");
      continue;
    }

    if (equationStart(line)) {
      const first = line.trim();
      const close = first.startsWith("$$") ? "$$" : "\\]";
      let j = i;
      let source = first;
      let from = 2;
      while (source.length <= maxMathLength + 2 && findClosing(source, close, from) === -1
        && j + 1 < lines.length && lines[j + 1]!.trim() && !FENCE.test(lines[j + 1]!)) {
        from = source.length + 1;
        source += "\n" + lines[++j]!.trim();
      }
      const match = mathAt(source, 0, true);
      if (match && (close === "$$" || match.end === source.length)) {
        out.push(formula(match.expression, true, source.slice(0, match.end)) + renderInline(source.slice(match.end)));
        i = j + 1;
        continue;
      }
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      out.push("<h" + level + ">" + renderInline(heading[2] ?? "") + "</h" + level + ">");
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push("<hr>"); i++; continue; }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && (QUOTE.test(lines[i]!) || (lines[i]!.trim() && !startsBlock(lines, i)))) {
        inner.push(lines[i]!.replace(/^ {0,3}> ?/, ""));
        i++;
      }
      out.push("<blockquote>" + renderBlocks(inner) + "</blockquote>");
      continue;
    }

    if (isTableStart(lines, i)) {
      const header = splitRow(line);
      const aligns = tableAlignments(lines[i + 1]!)!;
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|") && !FENCE.test(lines[i]!) && !equationStart(lines[i]!)) {
        rows.push(splitRow(lines[i]!));
        i++;
      }
      const cell = (tag: "th" | "td", value: string, column: number) => {
        const align = aligns[column];
        return "<" + tag + (align ? ' align="' + align + '"' : "") + ">" + renderInline(value) + "</" + tag + ">";
      };
      out.push('<div class="md-table-wrap" tabindex="0" role="region" aria-label="Table"><table><thead><tr>'
        + header.map((value, column) => cell("th", value, column)).join("") + "</tr></thead>"
        + (rows.length ? "<tbody>" + rows.map((row) => "<tr>" + header.map((_, column) => cell("td", row[column] ?? "", column)).join("")
          + "</tr>").join("") + "</tbody>" : "")
        + "</table></div>");
      continue;
    }

    const item = LIST_ITEM.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2]!);
      const baseIndent = item[1]!.length;
      const items: string[][] = [];
      const sameList = (candidate: RegExpExecArray) => candidate[1]!.length <= baseIndent + 1 && /\d/.test(candidate[2]!) === ordered;
      while (i < lines.length) {
        const match = LIST_ITEM.exec(lines[i]!);
        if (!match || !sameList(match)) break;
        const contentIndent = match[1]!.length + match[2]!.length + Math.max(1, match[3]?.length ?? 1);
        const content = [match[4] ?? ""];
        i++;
        while (i < lines.length) {
          const next = lines[i]!;
          if (!next.trim()) {
            const after = lines[i + 1];
            if (after !== undefined && after.trim() && after.length - after.trimStart().length >= contentIndent) {
              content.push("");
              i++;
              continue;
            }
            break;
          }
          const indent = next.length - next.trimStart().length;
          const nextItem = LIST_ITEM.exec(next);
          if (indent >= contentIndent || (nextItem && nextItem[1]!.length > baseIndent + 1)) {
            content.push(next.slice(Math.min(indent, contentIndent)));
            i++;
            continue;
          }
          if (nextItem || startsBlock(lines, i)) break;
          content.push(next.trim());
          i++;
        }
        items.push(content);
        // A blank line between items of the same list is skipped.
        if (i < lines.length && !lines[i]!.trim() && lines[i + 1] !== undefined) {
          const after = LIST_ITEM.exec(lines[i + 1]!);
          if (after && sameList(after)) i++;
        }
      }
      const tag = ordered ? "ol" : "ul";
      const startNumber = ordered ? Number.parseInt(item[2]!, 10) : 1;
      const startAttr = ordered && startNumber !== 1 ? ' start="' + startNumber + '"' : "";
      out.push("<" + tag + startAttr + ">" + items.map((content) => {
        const nested = content.slice(1).some((l) => l.trim());
        const body = nested ? renderBlocks(content)
          : renderInline(content[0] ?? "") + content.slice(1).filter((l) => l.trim()).map((l) => "\n<br>" + renderInline(l.trim())).join("");
        return "<li>" + body + "</li>";
      }).join("") + "</" + tag + ">");
      continue;
    }

    const paragraph: string[] = [line.trim()];
    i++;
    while (i < lines.length && lines[i]!.trim() && !startsBlock(lines, i)) {
      paragraph.push(lines[i]!.trim());
      i++;
    }
    out.push("<p>" + paragraph.map((part) => renderInline(part)).join("\n<br>") + "</p>");
  }
  return out.join("");
}

const MARKDOWN_CACHE_LIMIT = 512;
const MARKDOWN_CACHE_MAX_CHARS = 65_536;
const markdownCache = new Map<string, string>();

/** Renders Markdown message text to safe HTML without reading or updating the cache. */
export function renderMarkdownUncached(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  return '<div class="md">' + renderBlocks(lines).replace(/<\/(p|h[1-6]|ul|ol|li|blockquote|pre|table|div)>/g, "</$1>\n") .replace(/\n$/, "") + "</div>";
}

/** Renders Markdown message text to safe HTML. Plain text keeps its line breaks. */
export function renderMarkdown(source: string): string {
  if (source.length > MARKDOWN_CACHE_MAX_CHARS) return renderMarkdownUncached(source);
  const cached = markdownCache.get(source);
  if (cached !== undefined) {
    // Refresh LRU order
    markdownCache.delete(source);
    markdownCache.set(source, cached);
    return cached;
  }
  const rendered = renderMarkdownUncached(source);
  if (rendered.length > MARKDOWN_CACHE_MAX_CHARS) return rendered;
  if (markdownCache.size >= MARKDOWN_CACHE_LIMIT) {
    const oldest = markdownCache.keys().next().value;
    if (oldest !== undefined) markdownCache.delete(oldest);
  }
  markdownCache.set(source, rendered);
  return rendered;
}

// Keep the slower cadence and the append-only path in sync in both chat types.
function plainPreview(raw: string) {
  return raw.length > 6_000;
}

export function streamPreviewInterval(raw: string) {
  return plainPreview(raw) ? 100 : 40;
}

// Partial renders change on every chunk. Reserve the LRU for completed messages.
export function renderStreamPreview(raw: string): string {
  const plain = plainPreview(raw);
  const content = plain ? escapeHtml(raw) : renderMarkdownUncached(raw);
  return `<div class="message-text markdown" data-stream-output${plain ? " data-plain-preview" : ""}>${content}</div>`;
}

export function updateStreamPreview(text: HTMLElement, raw: string) {
  const plain = plainPreview(raw);
  text.toggleAttribute("data-plain-preview", plain);
  if (!plain) {
    text.innerHTML = renderMarkdownUncached(raw);
    return;
  }
  const node = text.firstChild;
  if (node instanceof Text && !node.nextSibling && raw.startsWith(node.data)) {
    node.appendData(raw.slice(node.length));
  } else {
    text.textContent = raw;
  }
}
