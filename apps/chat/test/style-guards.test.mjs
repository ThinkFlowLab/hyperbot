import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const css = read("public/chat.css");
const ui = readdirSync(new URL("../src/ui/", import.meta.url)).filter(file => file.endsWith(".ts"));
const source = read("src/ui/main.ts");

function checkStyles(sheet) {
  const clean = sheet.replace(/\/\*[\s\S]*?\*\/|:root\s*\{[^}]*\}/g, s => s.replace(/[^\n]/g, " "));
  function limit(pattern, max, label) {
    const matches = [...clean.matchAll(pattern)];
    if (matches.length <= max) return;
    const lines = matches.map(m => clean.slice(0, m.index).split("\n").length);
    assert.fail(`chat.css ${label} exceeds ${max} on lines ${lines.join(", ")}`);
  }
  limit(/#[a-f\d]{3,8}\b/gi, 0, "hex color");
  limit(/\brgba?\s*\(/gi, 0, "hardcoded rgb color");
  limit(/z-index\s*:\s*-?\d+/gi, 0, "numeric z-index");
  limit(/dialog[^{}]*?#notice\b/g, 1, "dialog notice");
}

function checkUI(file, text) {
  const report = (index, label) => assert.fail(`${file}:${text.slice(0, index).split("\n").length} ${label}`);
  const dialog = /createElement\s*\(\s*["'`]dialog["'`]\s*\)/.exec(text);
  if (dialog) report(dialog.index, "use the shared dialog helper");
  if (file !== "main.ts") return;
  const footer = /<footer class="composer-wrap">[\s\S]*?<\/footer>/.exec(text);
  assert.ok(footer, "main.ts missing composer");
  const slots = new Set(["form#composer", "div#composer-quote", "textarea#message-text", "div#composer-files",
    "div.composer-actions", "div.actions", "div#mention-controls", "input#attachment-picker", "button#attach-files", "button#mention-bot",
    "button#steer-message", "button#task-status", "button#stop-message", "button#send-message", "span"]);
  for (const tag of footer[0].matchAll(/<([a-z][\w-]*)\b([^>]*)>/gi)) {
    if (tag.index === 0) continue;
    const [, name, attrs] = tag;
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
    const cls = /\bclass="([^"]+)"/.exec(attrs)?.[1];
    const slot = name + (id ? "#" + id : cls ? "." + cls : "");
    if (!slots.has(slot)) report(footer.index + tag.index, "unexpected composer element " + slot);
  }
}

test("Chat styles, dialog carrier and composer slots stay within the recorded baseline", () => {
  checkStyles(css);
  for (const file of ui) checkUI(file, read("src/ui/" + file));
  const html = read("public/index.html");
  assert.equal(html.match(/id="notice"/g)?.length, 1);
  assert.deepEqual([...html.matchAll(/<dialog id="([^"]+)"/g)].map(m => m[1]), ["sheet", "confirm-dialog", "artifact-preview", "desktop"]);
});

test("style guards reject accidental overrides and extra composer content", () => {
  for (const rule of [".bad { color: #ff0000 }", ".bad { z-index: 99 }", "dialog.foo #notice { display: none }"]) {
    assert.throws(() => checkStyles(css + "\n" + rule), /chat.css .*lines/);
  }
  assert.throws(() => checkUI("settings.ts", 'document.createElement("dialog")'), /settings.ts:1/);
  assert.throws(() => checkUI("main.ts", source.replace("</form></footer>", '<aside id="extra"></aside></form></footer>')),
    /main.ts:\d+ unexpected composer element aside#extra/);
});

for (const theme of ["light", "dark"]) test(`Chat text and control pairs meet WCAG AA in the ${theme} palette`, () => {
  const palette = theme === "light" ? css.split('[data-appearance="dark"]:root')[0] : css;
  const values = new Map([...palette.matchAll(/--([\w-]+):\s*#([\da-f]+);/gi)].map(m => [m[1], m[2]]));
  function luminance(key) {
    const hex = values.get(key);
    const rgb = (hex.length === 3 ? hex.replace(/./g, "$&$&") : hex).match(/../g).map(c => parseInt(c, 16) / 255);
    return rgb.reduce((sum, c, i) => sum + [0.2126, 0.7152, 0.0722][i]
      * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), 0);
  }
  for (const [bg, text] of [["accent", "accent-ink"], ["user", "user-text"], ["user-hover", "user-text"], ["bubble", "nav-text"],
    ["canvas", "muted"], ["canvas", "focus"], ["canvas", "status-working"], ["canvas", "status-online"], ["canvas", "status-offline"],
    ["canvas", "trace-worker"], ["canvas", "trace-compact"], ["canvas", "trace-opening"], ["canvas", "trace-steer"],
    ["soft", "ink"], ...["ok", "pending", "danger"].map(k => ["status-" + k, k + "-ink"])]) {
    const a = luminance(bg), b = luminance(text);
    assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5, bg + " / " + text);
  }
});
