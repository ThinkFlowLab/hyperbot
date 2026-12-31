// Unit regression tests for issue #367: Copy buttons on messages and fenced code blocks.
import assert from "node:assert/strict";
import test from "node:test";
import { renderMarkdown } from "../../apps/chat/src/ui/markdown.ts";
import { codeBlockText, copyText } from "../../apps/chat/src/ui/copy.ts";

test("Fenced code blocks get a header Copy button outside the code element", () => {
  const html = renderMarkdown("```ts\nconst x = 1 < 2;\n```");
  assert.match(html, /<div class="md-code-block" data-language="ts"><div class="md-code-header"><span class="md-code-lang">ts<\/span>/);
  assert.match(html, /<button class="copy-code" type="button" data-cmd="copy-code" aria-label="Copy code">Copy<\/button><\/div>/);
  // The button and language label are never inside <pre><code>, so selecting or reading the code stays exact.
  const code = /<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1];
  assert.equal(code, "const x = 1 &lt; 2;\n");
  assert.doesNotMatch(code ?? "", /Copy|button/);
  const plain = renderMarkdown("```\nplain\n```");
  assert.match(plain, /<div class="md-code-header"><button class="copy-code"/);
  assert.doesNotMatch(plain, /md-code-lang/);
});

test("Code block Copy button markup cannot be injected through the fence language", () => {
  const html = renderMarkdown('```"><button data-cmd=copy-code>\nx\n```');
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<button data-cmd=copy-code>/);
});

test("codeBlockText returns the exact code without the renderer's trailing newline", () => {
  assert.equal(codeBlockText({ textContent: "echo one\necho two\n" }), "echo one\necho two");
  assert.equal(codeBlockText({ textContent: "trailing spaces  \n" }), "trailing spaces  ");
  assert.equal(codeBlockText({ textContent: "ends with blank line\n\n" }), "ends with blank line\n");
  assert.equal(codeBlockText({ textContent: "" }), "");
  assert.equal(codeBlockText(null), "");
});

class FakeElement {}
globalThis.HTMLElement ??= FakeElement;

function fakeDocument({ execResult = true, throwOnExec = false } = {}) {
  const previous = Object.setPrototypeOf({ focus: () => doc.focused.push("previous") }, FakeElement.prototype);
  const doc = {
    created: [], focused: [], execCalls: 0,
    activeElement: previous,
    body: { append() {} },
    createElement() {
      const area = { value: "", style: {}, removed: false,
        setAttribute() {}, select() {}, setSelectionRange() {}, remove() { this.removed = true; } };
      doc.created.push(area);
      return area;
    },
    execCommand(command) {
      doc.execCalls++;
      if (throwOnExec) throw new Error("blocked");
      return command === "copy" && execResult;
    },
  };
  return doc;
}

test("copyText uses the asynchronous Clipboard API when it is available", async () => {
  const writes = [];
  const doc = fakeDocument();
  assert.equal(await copyText("raw **message**", { writeText: async (text) => { writes.push(text); } }, doc), "copied");
  assert.deepEqual(writes, ["raw **message**"]);
  assert.equal(doc.execCalls, 0);
});

test("copyText falls back to a temporary textarea when the Clipboard API is missing or rejects", async () => {
  const missing = fakeDocument();
  assert.equal(await copyText("line 1\nline 2", undefined, missing), "copied");
  assert.equal(missing.created[0].value, "line 1\nline 2");
  assert.equal(missing.created[0].removed, true, "temporary textarea is removed");
  assert.deepEqual(missing.focused, ["previous"], "focus returns to the previously focused element");

  const rejected = fakeDocument();
  assert.equal(await copyText("x", { writeText: async () => { throw new Error("NotAllowedError"); } }, rejected), "copied");
  assert.equal(rejected.execCalls, 1);
});

test("copyText reports failure when neither clipboard path works", async () => {
  assert.equal(await copyText("x", undefined, fakeDocument({ execResult: false })), "failed");
  assert.equal(await copyText("x", undefined, fakeDocument({ throwOnExec: true })), "failed");
  assert.equal(await copyText("x", undefined, { body: null, createElement() { throw new Error("unused"); } }), "failed");
});
