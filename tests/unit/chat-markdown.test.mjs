// Regression tests for issue #364: assistant messages in @hyperbot/chat render Markdown safely.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderMarkdown, renderStreamPreview, safeHref, streamPreviewInterval } from "../../apps/chat/src/ui/markdown.ts";

const LINK = 'target="_blank" rel="noopener noreferrer"';

test("Markdown renderer keeps HTML, script and event-handler payloads escaped", () => {
  const payloads = [
    '<script>alert(1)</script>',
    '<img src=x onerror="alert(1)">',
    '<svg onload=alert(1)>',
    '<iframe src="https://evil.example"></iframe>',
    '"><script>alert(1)</script>',
    "<div onclick='alert(1)'>x</div>",
    '| a | b |\n|---|---|\n| <script>alert(1)</script> | <img src=x onerror=alert(1)> |',
    '```html\n<script>alert(1)</script>\n```',
    '`<script>alert(1)</script>`',
    '# <script>alert(1)</script>',
    '- <img src=x onerror=alert(1)>',
    '> <script>alert(1)</script>',
    '**<script>alert(1)</script>**',
    '[<script>alert(1)</script>](https://example.com/?a="onmouseover="alert(1))',
    '[x](https://example.com/"onmouseover="alert(1))',
  ];
  for (const payload of payloads) {
    const html = renderMarkdown(payload);
    assert.doesNotMatch(html, /<(script|img|svg|iframe|div onclick)\b/i, payload);
    assert.doesNotMatch(html, /<[a-z]+[^>]*\son\w+\s*=/i, payload);
    if (payload.includes("<")) assert.match(html, /&lt;/, payload);
  }
  const link = renderMarkdown('[x](https://example.com/"onmouseover="alert(1))');
  assert.doesNotMatch(link, /onmouseover="alert/);
});

test("Markdown renderer never turns javascript:, data:, vbscript: or other unsafe schemes into links", () => {
  const unsafe = [
    "[x](javascript:alert(1))",
    "[x](JavaScript:alert(1))",
    "[x]( javascript:alert(1))",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](vbscript:msgbox(1))",
    "[x](file:///etc/passwd)",
    "[x](/relative/path)",
    "[x](//evil.example/path)",
    "[x](mailto:someone@example.com)",
    "![x](javascript:alert(1))",
    "<javascript:alert(1)>",
  ];
  for (const source of unsafe) {
    const html = renderMarkdown(source);
    assert.doesNotMatch(html, /<a\b/i, source);
    assert.doesNotMatch(html, /href=/i, source);
  }
  for (const href of ["javascript:alert(1)", "data:text/html,x", "vbscript:x", "JAVASCRIPT:x", " https://ok.example"]) {
    if (href.trim().startsWith("https://")) continue;
    assert.equal(safeHref(href), undefined, href);
  }
  assert.equal(safeHref("https://ok.example/a"), "https://ok.example/a");
  assert.equal(safeHref("HTTP://ok.example"), "HTTP://ok.example");
});

test("Markdown renderer renders GFM pipe tables inside a horizontally scrollable wrapper", () => {
  const html = renderMarkdown([
    "| # | Link | Title | Label |",
    "| --- | :---: | ---: | --- |",
    "| 364 | [issue](https://github.com/ThinkFlowLab/hyperbot/issues/364) | Markdown | `priority:P1` |",
    "| 365 | https://example.com/365 | SSE | bug |",
  ].join("\n"));
  assert.match(html, /<div class="md-table-wrap"[^>]*>\s*<table>/);
  assert.match(html, /<thead><tr><th>#<\/th><th align="center">Link<\/th><th align="right">Title<\/th><th>Label<\/th><\/tr><\/thead>/);
  assert.equal((html.match(/<tr>/g) ?? []).length, 3);
  assert.match(html, /<td align="center"><a href="https:\/\/github\.com\/ThinkFlowLab\/hyperbot\/issues\/364" target="_blank" rel="noopener noreferrer">issue<\/a><\/td>/);
  assert.match(html, /<code>priority:P1<\/code>/);
  assert.match(html, /<\/table>\s*<\/div>/);
  // Tables without outer pipes are recognised too, and a lone pipe line stays a paragraph.
  assert.match(renderMarkdown("a | b\n--- | ---\n1 | 2"), /<table>/);
  assert.doesNotMatch(renderMarkdown("a | b\nplain"), /<table>/);
});

test("Markdown renderer makes bare http(s) URLs and [label](url) links clickable and opens them safely", () => {
  const bare = renderMarkdown("See https://example.com/issues/123 for details.");
  assert.ok(bare.includes(`<a href="https://example.com/issues/123" ${LINK}>https://example.com/issues/123</a> for details.`), bare);
  const dotted = renderMarkdown("See https://example.com/issues/123.");
  assert.ok(dotted.includes(`<a href="https://example.com/issues/123" ${LINK}>https://example.com/issues/123</a>.`), dotted);
  const http = renderMarkdown("http://example.com/a?b=1&c=2");
  assert.ok(http.includes(`<a href="http://example.com/a?b=1&amp;c=2" ${LINK}>http://example.com/a?b=1&amp;c=2</a>`), http);
  const md = renderMarkdown("Open [the docs](https://docs.example.com/guide).");
  assert.ok(md.includes(`<a href="https://docs.example.com/guide" ${LINK}>the docs</a>`), md);
  const auto = renderMarkdown("<https://auto.example/x>");
  assert.ok(auto.includes(`<a href="https://auto.example/x" ${LINK}>https://auto.example/x</a>`), auto);
  // URLs inside code stay literal.
  assert.doesNotMatch(renderMarkdown("`https://example.com`"), /<a\b/);
  assert.doesNotMatch(renderMarkdown("```\nhttps://example.com\n```"), /<a\b/);
});

test("Markdown renderer renders inline code, fenced code blocks, bold, italic, lists, headings and quotes", () => {
  assert.match(renderMarkdown("Use `priority:P0` here"), /Use <code>priority:P0<\/code> here/);
  assert.match(renderMarkdown("``a ` b``"), /<code>a ` b<\/code>/);
  const fenced = renderMarkdown("```ts\nconst x = 1 < 2;\n```");
  assert.match(fenced, /<div class="md-code-block" data-language="ts"><div class="md-code-header"><span class="md-code-lang">ts<\/span><button class="copy-code" type="button" data-cmd="copy-code" aria-label="Copy code">Copy<\/button><\/div>\n<pre><code class="language-ts">const x = 1 &lt; 2;\n<\/code><\/pre>\n<\/div>/);
  assert.match(renderMarkdown("```\nplain\n```"), /<pre><code>plain\n<\/code><\/pre>/);
  assert.match(renderMarkdown("```\"><script>\nx\n```"), /<pre><code>x\n<\/code><\/pre>/);
  assert.match(renderMarkdown("**bold** and *italic* and _em_"), /<strong>bold<\/strong> and <em>italic<\/em> and <em>em<\/em>/);
  assert.match(renderMarkdown("snake_case_name"), /snake_case_name/);
  assert.match(renderMarkdown("- one\n- two\n  - nested"), /<ul><li>one<\/li>\n?<li><p>two<\/p>\n?<ul><li>nested<\/li>\n?<\/ul>\n?<\/li>\n?<\/ul>\n?/);
  assert.match(renderMarkdown("1. a\n2. b"), /<ol><li>a<\/li>\n?<li>b<\/li>\n?<\/ol>\n?/);
  assert.match(renderMarkdown("3. a\n4. b"), /<ol start="3">/);
  assert.match(renderMarkdown("## Heading"), /<h2>Heading<\/h2>/);
  assert.match(renderMarkdown("> quoted"), /<blockquote><p>quoted<\/p>\n<\/blockquote>/);
  // Plain multi-line replies keep their line breaks.
  assert.match(renderMarkdown("Hello\nworld"), /<p>Hello\n<br>world<\/p>/);
  // Rendered blocks keep the source line breaks in textContent, so text-based checks still see them.
  assert.match(renderMarkdown("encoding\nhttps://docs.python.org/3.12/library/pathlib.html"), /encoding\n<br><a /);
});

test("Chat serves the Markdown renderer and renders pending and streaming replies", async () => {
  const main = await readFile(new URL("../../apps/chat/src/ui/main.ts", import.meta.url), "utf8");
  const server = await readFile(new URL("../../apps/chat/src/server.ts", import.meta.url), "utf8");
  assert.match(server, /"\/markdown\.js": \[new URL\("\.\/ui\/markdown\.js"/);
  assert.match(main, /data-pending-reply>\$\{renderMarkdown\(run\.output\)\}/);
  assert.match(main, /renderStreamPreview\(run\.outputPreview/);
  assert.match(main, /updateStreamPreview\(text, raw\)/);
});

test("stream cadence and literal preview switch together at 6,001 characters", () => {
  for (const length of [6000, 6001, 12000, 12001]) {
    const raw = "**bold** <em>literal</em>".padEnd(length, "文");
    const html = renderStreamPreview(raw);
    assert.equal(html.includes("data-plain-preview"), length > 6000);
    assert.equal(streamPreviewInterval(raw), length > 6000 ? 100 : 40);
    if (length === 6000) assert.ok(html.includes(renderMarkdown(raw)));
    else {
      assert.ok(html.includes("**bold** &lt;em&gt;literal&lt;/em&gt;"));
      assert.doesNotMatch(html, /<em>|<strong>/);
    }
    assert.match(renderMarkdown(raw), /<strong>bold<\/strong>/);
  }
});

test("streamed bare URLs stay plain text until the host arrives", () => {
  for (const prefix of ["https://", "http://", "HTTPS://"]) {
    for (const ending of ["", " more", "<", '"', "'"]) {
      const partial = renderMarkdown("Source " + prefix + ending);
      assert.ok(partial.includes(prefix));
      assert.doesNotMatch(partial, /<a /);
    }
    assert.match(renderMarkdown("Source " + prefix + "example.org/doc"), /<a /);
  }
});

test("Chat renders inline and display math, preserving pipes inside table formulas", () => {
  const html = renderMarkdown([
    String.raw`行内 $x_1^2$ 和 \(\sqrt{2}\) 与 **加粗**`,
    "$$", String.raw`\frac{a}{b}`, "$$",
    String.raw`\[\sum_{k=1}^n k\]`,
    "| 指标 | 数值 |", "| :--- | ---: |",
    String.raw`| $|x|$ | $\frac{1}{2}$ |`,
    String.raw`| a\|b | 3 |`,
  ].join("\n"));
  assert.equal((html.match(/<math\b/g) ?? []).length, 6);
  assert.equal((html.match(/display="block"/g) ?? []).length, 2);
  assert.match(html, /<msqrt>/);
  assert.match(html, /<mfrac>/);
  assert.match(html, /<strong>加粗<\/strong>/);
  assert.match(html, /<td align="left">a\|b<\/td>/);
  assert.equal((html.match(/<td align="right">/g) ?? []).length, 2);
});

test("math delimiters leave code, currency, incomplete streams and unsafe commands inert", () => {
  const literal = renderMarkdown(["Price $5 and $10", String.raw`\$5 plus \$7`, "`$x$`", "```tex", "$$x$$", "```", "$$",
    String.raw`\frac{1}`].join("\n"));
  assert.doesNotMatch(literal, /<math\b/);
  assert.match(literal, /<code>\$x\$<\/code>/);
  assert.match(renderMarkdown("Price $5, code `$x$`"), /Price \$5, code <code>\$x\$<\/code>/);
  assert.match(renderMarkdown("|Price|Formula|\n|---|---|\n|$5|$x$|"), /<td>\$5<\/td><td><span class="md-math">/);
  assert.match(literal, /Price \$5 and \$10/);
  assert.match(literal, /\$5 plus \$7/);
  assert.doesNotMatch(renderMarkdown(String.raw`$\unknown{<img src=x>}$`), /<img|<math/);
  assert.doesNotMatch(renderMarkdown("$" + "x".repeat(4097) + "$"), /<math/);
  assert.match(renderMarkdown("$$\nx^2\n$$。"), /<msup>.*<\/span>。/s);
  const hostile = renderMarkdown(String.raw`$\href{javascript:alert(1)}{link}$ $\includegraphics{https://example.com/image}$ $\htmlClass{x}{y}$`);
  assert.doesNotMatch(hostile, /<a\b|\shref=|<img|<script|class="x"/i);
});
