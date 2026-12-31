import { testDirectory } from "../support/process.mjs";
import assert from "node:assert/strict";
import { realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { toolServices } from "../../packages/core/dist/index.js";
import { skillCatalogPlugin, skillReadCapabilities } from "../../packages/skills/dist/index.js";
import { toolReply, ToolResultPages } from "../../packages/execution/dist/tool-results.js";

const scope = { runId: "skill-run", botId: "bot", userId: "user", appId: null, groupId: null };
const limits = { documentBytes: 49_152, resourceBytes: 16_384 };

async function fixture(t, bytes = 26_000) {
  const root = await realpath(await testDirectory(t, "skill-limits-"));
  const prefix = "---\nname: large-skill\ndescription: Large instructions\n---\n";
  const markdown = prefix + "x".repeat(bytes - prefix.length - 4) + "TAIL";
  await writeFile(join(root, "SKILL.md"), markdown);
  const entry = { name: "large-skill", file: pathToFileURL(join(root, "SKILL.md")), grants: [{ botId: "bot", userId: "user" }] };
  let provider;
  const runtime = { loadSkill: async (_name, content, _signal, resources) => ({ content, resources }) };
  skillCatalogPlugin([() => [entry]]).activate({ require: () => runtime,
    contribute(service, value) { if (service === toolServices.scoped) provider = value; } });
  const execute = async (args = { name: entry.name }) => {
    const offered = provider.definitions(scope).find(tool => tool.definition.name === "read_skill");
    assert.ok(offered);
    return provider.execute(offered, args, { ...scope, signal: AbortSignal.timeout(2000) });
  };
  return { root, entry, provider, runtime, markdown, execute };
}

test("the Skill catalog rejects a directory alias even for an authorized file", async t => {
  const f = await fixture(t, 1000);
  assert.equal((await f.execute()).content, f.markdown);
  const alias = join(await realpath(await testDirectory(t, "skill-alias-")), "linked");
  await symlink(f.root, alias, "dir");
  f.entry.file = pathToFileURL(join(alias, "SKILL.md"));
  assert.deepEqual(f.provider.definitions(scope), []);
});

test("larger Skills require trusted opt-in and preserve Bot grants and revision binding", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.provider.definitions(scope), [], "the default still rejects a 26 KB Skill");
  f.entry.readLimits = limits;
  assert.equal((await f.execute()).content, f.markdown);
  assert.deepEqual(f.provider.definitions({ ...scope, botId: "other" }), []);
  assert.deepEqual(f.provider.definitions({ ...scope, userId: "other" }), []);
  assert.deepEqual(f.provider.definitions({ ...scope, groupId: "other" }), []);
  f.entry.userOnly = true;
  assert.deepEqual(f.provider.definitions(scope), []);
  assert.equal(f.provider.definitions({ ...scope, explicitSkill: f.entry.name }).length, 1);
  f.entry.userOnly = false;
  await assert.rejects(f.execute({ name: f.entry.name, path: "../SKILL.md" }), /resource unavailable/);
  const offered = f.provider.definitions(scope)[0];
  assert.equal(offered.definition.parameters.additionalProperties, false);
  assert.equal(offered.definition.parameters.properties.readLimits, undefined, "the model cannot increase limits");
  f.entry.readLimits = { ...limits, documentBytes: 30_000 };
  await assert.rejects(f.provider.execute(offered, { name: f.entry.name }, { ...scope, signal: AbortSignal.timeout(2000) }), /revision changed/);
  f.entry.readLimits = limits;
  await writeFile(join(f.root, "SKILL.md"), f.markdown + "changed");
  await assert.rejects(f.provider.execute(offered, { name: f.entry.name }, { ...scope, signal: AbortSignal.timeout(2000) }), /revision changed/);
});

test("read_skill discovers a valid UTF-8 frontmatter beyond 2 KiB", async t => {
  const f = await fixture(t);
  const prefix = "---\r\nname: large-skill\r\ndescription: Long metadata\r\nmetadata: ";
  const markdown = prefix + "界".repeat(700) + "\r\n---\r\n\r\nRead these instructions.\r\n";
  assert.ok(Buffer.byteLength(markdown.split("\r\n---\r\n")[0]) > 2048);
  await writeFile(f.entry.file, markdown);
  assert.equal((await f.execute()).content, markdown);

  const explicitOnly = markdown.replace("\r\n---\r\n", "\r\ndisable-model-invocation: true\r\n---\r\n");
  await writeFile(f.entry.file, explicitOnly);
  assert.deepEqual(f.provider.definitions(scope), []);
  assert.equal(f.provider.definitions({ ...scope, explicitSkill: f.entry.name }).length, 1);

  // An incomplete header cannot be mistaken for an authorized catalog entry.
  await writeFile(f.entry.file, prefix + "界".repeat(700));
  assert.deepEqual(f.provider.definitions(scope), []);
});

test("source byte caps, resource caps and bundle caps stay hard bounded", async t => {
  const f = await fixture(t, 7000);
  f.entry.readLimits = limits;
  const reference = join(f.root, "large.md");
  await writeFile(reference, "r".repeat(12_000));
  f.entry.resources = [{ path: "references/large.md", file: pathToFileURL(reference) }];
  assert.equal((await f.execute({ name: f.entry.name, path: "references/large.md" })).content.length, 12_000);
  f.entry.readLimits = undefined;
  assert.deepEqual(f.provider.definitions(scope), [], "legacy resource limit remains 4 KB");
  for (const invalid of [{ documentBytes: 49_153 }, { resourceBytes: 16_385 }, { documentBytes: NaN }, { resourceBytes: 0 }]) {
    f.entry.readLimits = invalid;
    assert.deepEqual(f.provider.definitions(scope), []);
  }
  f.entry.readLimits = limits;
  f.entry.resources = Array.from({ length: 5 }, (_, i) => ({ path: `references/${i}.md`, file: pathToFileURL(reference) }));
  assert.deepEqual(f.provider.definitions(scope), [], "the complete Skill bundle must fit 64 KB");
  f.entry.resources = [];
  await writeFile(join(f.root, "SKILL.md"), "界".repeat(17_000));
  assert.deepEqual(f.provider.definitions(scope), [], "limits count bytes, not just Unicode characters");
  assert.equal(skillReadCapabilities.maxDocumentBytes, 49_152);
  assert.equal(skillReadCapabilities.maxBundleBytes, 65_536);
});

test("permissions and revisions are rechecked after the native Worker returns", async t => {
  const f = await fixture(t);
  f.entry.readLimits = limits;
  f.runtime.loadSkill = async (_name, content) => { f.entry.grants = []; return { content }; };
  await assert.rejects(f.execute(), /permission or revision changed/);
});

test("large native Skill results use ordinary run-scoped tool-result pages without loss", async t => {
  const f = await fixture(t);
  f.entry.readLimits = limits;
  const { content } = await f.execute();
  const resultLimits = { inlineLimit: 24_576, pageSize: 12_000 };
  const id = "00000000-0000-0000-0000-000000000001";
  const first = JSON.parse(toolReply({ id, status: "complete", content }, true, resultLimits));
  const pages = new ToolResultPages({ hostExecutionRequest: () => ({ toolResultLimits: resultLimits }),
    tools: { completedResult: (run, result) => run === scope.runId && result === id ? content : undefined } });
  let text = first.text, offset = first.next_offset, calls = 1;
  while (offset !== null) {
    const page = JSON.parse((await pages.execute(undefined, { result_id: id, offset }, { ...scope, signal: AbortSignal.timeout(2000) })).content);
    text += page.text;
    offset = page.next_offset;
    calls++;
  }
  assert.equal(calls, 3);
  assert.equal(text, content);
  const denied = await pages.execute(undefined, { result_id: id, offset: first.next_offset }, { ...scope, runId: "other", signal: AbortSignal.timeout(2000) });
  assert.match(denied.content, /tool_result_unavailable/);
  assert.equal(toolReply({ id, status: "complete", content: "e".repeat(18_000) }, true, resultLimits).length, 18_000);
});

test("encoded continuations never become new paged results", async () => {
  const id = "00000000-0000-0000-0000-000000000001";
  const runId = "owner";
  const signal = AbortSignal.timeout(3000);
  for (const [limits, content] of [
    [{ inlineLimit: 1024, pageSize: 3000 }, "📕abc".repeat(2200)],
    [{ inlineLimit: 24_576, pageSize: 12_000 }, "\u0001".repeat(26_000)],
    [{ inlineLimit: 1024, pageSize: 512 }, "\n\\\"💡".repeat(3000)],
    [undefined, "文💡".repeat(17_000)],
  ]) {
    const reader = new ToolResultPages({ hostExecutionRequest: () => ({ toolResultLimits: limits }),
      tools: { completedResult: (run, result) => run === runId && result === id ? content : undefined } });
    const deliver = (id, value) => toolReply({ id, status: "complete", content: value }, true, limits);
    let response = deliver(id, content);
    let text = "";
    while (true) {
      assert(response.length <= (limits?.inlineLimit ?? 48_000));
      const page = JSON.parse(response);
      assert.equal(page.result_id, id);
      assert(page.text.length > 0 && page.text.length <= (limits?.pageSize ?? 3000));
      text += page.text;
      if (page.next_offset === null) break;
      assert.equal(page.next_offset, text.length);
      const next = await reader.execute(undefined, { result_id: id, offset: page.next_offset }, { runId, signal });
      response = deliver("00000000-0000-0000-0000-000000000002", next.content);
    }
    assert.equal(text, content);
  }
});
