import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { memoryIndexTerms, memoryKeywordMatcher, KeywordMemories } from "../../packages/core/dist/index.js";
import { searchCandidates } from "../../packages/memory/dist/index.js";
import { cosineSearch } from "../../packages/memory-semantic/dist/index.js";
import { historyPage } from "../../packages/session-search/dist/history-page.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";
import { BotMemorySearch } from "../../packages/execution/dist/memory-search.js";
import { ToolRegistry } from "../../packages/execution/dist/tools.js";
import { skillCatalogPlugin } from "../../packages/skills/dist/index.js";

function referenceMemoryIndexTerms(input) {
  const text = input.normalize("NFKC").toLowerCase();
  const words = text.replace(/\p{Script=Han}+/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [];
  const pairs = Array.from(text.matchAll(/(?=(\p{Script=Han}{2}))/gu), (m) => m[1]);
  return [...new Set([...words, ...pairs])];
}

test("memoryIndexTerms and memoryKeywordMatcher match reference behavior including surrogate pairs", () => {
  const samples = [
    "",
    "中",
    "智能体记忆检索",
    "Project Alpha 2026: 智能体记忆检索 & SQLite FTS5！",
    "ＡＢＣ１２３　中文分词测试",
    "\u{20000}\u{20001}中\u{20002}",
    "foo-bar_baz 12345 性能优化性能测试",
  ];
  for (const sample of samples) {
    assert.deepEqual(memoryIndexTerms(sample), referenceMemoryIndexTerms(sample), `mismatch for: ${sample}`);
  }

  const matcher = memoryKeywordMatcher("智能体记忆检索 SQLite");
  assert.equal(matcher({ text: "关于智能体的讨论", tags: [] }), true);
  assert.equal(matcher({ text: "unrelated note", tags: ["sqlite"] }), true);
  assert.equal(matcher({ text: "unrelated note", tags: ["other"] }), false);
  // Verify 128-term cap preserves exact behavior on long inputs.
  const longInput = Array.from({ length: 160 }, (_, i) => `tok${i}`).join(" ") + " 尾部中文";
  const longMatcher = memoryKeywordMatcher(longInput);
  assert.equal(longMatcher({ text: "tok0", tags: [] }), true);
  assert.equal(longMatcher({ text: "prefix 尾部中文 suffix", tags: [] }), false);
});

test("cosineSearch matches Math.hypot semantics for normal and extreme vectors", async () => {
  const ac = new AbortController();
  const q = [1, 2, 3, 4];
  const vecs = [
    { id: "exact", version: 1, vector: [2, 4, 6, 8] },
    { id: "ortho", version: 1, vector: [4, -3, 2, -1] },
    { id: "zero", version: 1, vector: [0, 0, 0, 0] },
    { id: "mismatch", version: 1, vector: [1, 2] },
    { id: "nan", version: 1, vector: [1, NaN, 3, 4] },
  ];
  const search = cosineSearch(async () => q, () => vecs, 0.9);
  const hits = await search({ botId: "b1", query: "q", signal: ac.signal });
  assert.deepEqual(hits, [{ id: "exact", version: 1 }]);

  // Extreme exponent stability matching Math.hypot (1e-200 underflows naive sum-of-squares to 0).
  const extremeSearch = cosineSearch(async () => [1, 1], () => [
    { id: "huge", version: 1, vector: [1e200, 1e200] },
    { id: "tiny", version: 1, vector: [1e-200, 1e-200] },
  ], 0.99);
  const extremeHits = await extremeSearch({ botId: "b1", query: "q", signal: ac.signal });
  assert.deepEqual(extremeHits.map((h) => h.id).sort(), ["huge", "tiny"]);
});

test("ToolRegistry.valid reuses shared Ajv safely including schemas with $id", () => {
  const registry = new ToolRegistry([]);
  const makeOffer = (name, schema) => ({
    kind: "scoped",
    binding: `bind:${name}`,
    provider: { definitions: () => [], execute: async () => ({ content: "ok" }) },
    definition: { name, version: "1", effect: "read", description: name, parameters: schema },
  });

  const o1 = makeOffer("t1", {
    type: "object", properties: { q: { type: "string", minLength: 2 } }, required: ["q"], additionalProperties: false,
  });
  const o2 = makeOffer("t2", {
    $id: "https://example.test/shared-id",
    type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"], additionalProperties: false,
  });
  const o3 = makeOffer("t3", {
    $id: "https://example.test/shared-id",
    type: "object", properties: { flag: { type: "boolean" } }, required: ["flag"], additionalProperties: false,
  });

  assert.equal(registry.valid(o1, { q: "hi" }), true);
  assert.equal(registry.valid(o1, { q: "x" }), false);
  assert.equal(registry.valid(o2, { count: 3 }), true);
  assert.equal(registry.valid(o2, { count: 0 }), false);
  // Same $id with different schema must not collide or throw.
  assert.equal(registry.valid(o3, { flag: true }), true);
  assert.equal(registry.valid(o3, { count: 3 }), false);
});

test("shared scoped validators keep each provider and original binding", async () => {
  const providers = ["a", "b"].map((name) => ({
    definitions: ({ runId }) => [{
      binding: name + runId,
      definition: { name, version: "1", description: name, effect: "read", parameters: {
        type: "object", properties: { q: { type: "string" } }, required: ["q"],
      } },
    }],
    execute: async ({ binding }) => ({ content: name + ":" + binding }),
  }));
  const registry = new ToolRegistry([], providers, new Map(providers.map((p, i) => [p, "provider" + i])));
  const context = { signal: new AbortController().signal };
  for (let i = 0; i < 300; i++) {
    const offers = registry.available({ runId: String(i) }, new Set());
    for (const [j, name] of ["a", "b"].entries()) {
      assert.equal(registry.valid(offers[j], { q: i }), false);
      assert.deepEqual(await registry.execute(offers[j], { q: "ok" }, context), { content: name + ":" + name + i });
    }
  }
  assert.equal(registry.scopedValidators.size, 1);
});

test("scoped compiler rotation bounds misses and failures while preserving local references", () => {
  const id = "https://example.test/local";
  const definition = { name: "local", version: "1", description: "Local", effect: "read",
    parameters: { $id: id, type: "object", properties: { q: { type: "integer" } }, required: ["q"] } };
  const registry = new ToolRegistry([{ definitions: () => [definition] }]);
  const check = (parameters, q) => registry.valid({ kind: "scoped", definition: { ...definition, parameters } }, { q });
  const ref = { type: "object", allOf: [{ $ref: id }] };
  assert.equal(check(ref, 1), true);
  const first = registry.scopedCompiler;
  const schema = { type: "object", properties: { q: { const: 0 } } };
  for (let i = 0; i < 520; i++) {
    schema.properties.q.const = i;
    assert.equal(check(schema, i), true);
    assert.equal(check(schema, i - 1), false);
  }
  assert.notEqual(registry.scopedCompiler, first);
  assert.equal(registry.scopedValidators.size, 256);
  assert.equal(check(ref, "bad"), false);
  const current = registry.scopedCompiler;
  for (let i = 0; i < 257; i++) assert.throws(() => check({ type: "invalid" }, i), /schema is invalid/);
  assert.notEqual(registry.scopedCompiler, current);
  assert.equal(check({ ...ref, title: "after rotation" }, 1), true);
  assert.equal(registry.valid({ kind: "local", definition }, { q: 1 }), true);
});

test("hasMemories and recallCandidates respect audience, visibility, expiry, and fact state", () => {
  const store = new Store(":memory:");
  try {
    const bot = store.createBot("MemBot", "Be helpful", localOwnerId);
    const conv = store.createConversation(bot.id, localOwnerId);
    const grpA = store.groups.create("GroupA", localOwnerId);
    const grpB = store.groups.create("GroupB", localOwnerId);
    const bms = new BotMemorySearch(store, store, new KeywordMemories());
    const privScope = { botId: bot.id, userId: localOwnerId, appId: null, groupId: null, conversationId: conv.id, runId: "r1" };
    const grpAScope = { botId: bot.id, userId: localOwnerId, appId: null, groupId: grpA.id, conversationId: null, runId: "r2" };
    const grpBScope = { botId: bot.id, userId: localOwnerId, appId: null, groupId: grpB.id, conversationId: null, runId: "r3" };

    // Empty initially
    assert.equal(store.hasMemories(bot.id, undefined, null), false);
    assert.equal(bms.definitions(privScope).length, 0);

    // Add a groupA-only shared memory
    store.addMemory(bot.id, "Group A secret plan", { visibility: "shared", tags: ["plan"] }, { kind: "manual", groupId: grpA.id });
    assert.equal(store.hasMemories(bot.id, undefined, null), false);
    assert.equal(store.hasMemories(bot.id, "shared", grpA.id), true);
    assert.equal(store.hasMemories(bot.id, "shared", grpB.id), false);
    assert.equal(bms.definitions(privScope).length, 0);
    assert.equal(bms.definitions(grpAScope).length > 0, true);
    assert.equal(bms.definitions(grpBScope).length, 0);
    assert.equal(store.recallCandidates(bot.id, "plan", 10, undefined, null).length, 0);
    assert.equal(store.recallCandidates(bot.id, "plan", 10, "shared", grpA.id).length, 1);

    // Add a retracted fact in private scope — must NOT count as active/in-audience
    store.addMemory(bot.id, "Retracted fact", { visibility: "private" }, {
      kind: "manual", fact: { state: "retracted", key: "k1" },
    });
    assert.equal(store.hasMemories(bot.id, undefined, null), false);
    assert.equal(store.recallCandidates(bot.id, "Retracted", 10, undefined, null).length, 0);

    // Add an active private memory — now private scope sees it, grpB still does not
    const priv = store.addMemory(bot.id, "User prefers concise Rust examples", { visibility: "private", tags: ["rust"] });
    assert.equal(store.hasMemories(bot.id, undefined, null), true);
    assert.equal(bms.definitions(privScope).length > 0, true);
    assert.equal(store.hasMemories(bot.id, "shared", grpB.id), false);
    assert.deepEqual(store.recallCandidates(bot.id, "Rust", 10, undefined, null).map((m) => m.id), [priv.id]);
  } finally {
    store.close();
  }
});

test("session-search historyPage isolates shared FTS5 table cleanly across calls", () => {
  const turnsA = [
    { id: "a1", session: "s1", at: "2026-12-20T00:00:00Z", input: "alpha beta", output: "智能体记忆检索方案" },
    { id: "a2", session: "s2", at: "2026-12-21T00:00:00Z", input: "gamma", output: "unrelated content" },
  ];
  const turnsB = [
    { id: "b1", session: "s3", at: "2026-12-22T00:00:00Z", input: "delta", output: "完全不同的话题" },
  ];
  const resA = historyPage(turnsA, "智能体记忆检索", 0, false, 10, { asOf: "2026-12-25" });
  assert.equal(resA.turns[0].id, "a1");
  // Next call with a different corpus must not see any rows from turnsA
  const resB = historyPage(turnsB, "智能体记忆检索", 0, false, 10, { asOf: "2026-12-25" });
  assert.deepEqual(resB.turns.map((t) => t.id), ["b1"]);
  // Verify searchCandidates works cleanly too
  const found = searchCandidates("智能体记忆检索", [
    { id: "m1", botId: "b", text: "智能体记忆检索优化", tags: [], visibility: "private", pinned: false, version: 1,
      createdFrom: { kind: "manual" }, updatedFrom: { kind: "manual" } },
  ], "b", false, null);
  assert.equal(found.length, 1);
});

test("skillCatalogPlugin rejects symlinked skills and resources while indexing valid ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "hb-skill-sec-"));
  try {
    const validDir = join(dir, "valid-skill");
    mkdirSync(join(validDir, "references"), { recursive: true });
    writeFileSync(join(validDir, "SKILL.md"), "---\nname: valid-skill\ndescription: A valid skill\n---\nBody\n");
    writeFileSync(join(validDir, "references", "doc.md"), "Doc content\n");

    const symFileDir = join(dir, "sym-file-skill");
    mkdirSync(symFileDir, { recursive: true });
    symlinkSync(join(validDir, "SKILL.md"), join(symFileDir, "SKILL.md"));

    const symResDir = join(dir, "sym-res-skill");
    mkdirSync(join(symResDir, "references"), { recursive: true });
    writeFileSync(join(symResDir, "SKILL.md"), "---\nname: sym-res-skill\ndescription: Symlinked resource\n---\nBody\n");
    symlinkSync(join(validDir, "references", "doc.md"), join(symResDir, "references", "doc.md"));

    const grant = { botId: "b1", userId: "u1" };
    const catPlugin = skillCatalogPlugin([() => [
      {
        name: "valid-skill",
        file: pathToFileURL(join(validDir, "SKILL.md")),
        resources: [{ path: "references/doc.md", file: pathToFileURL(join(validDir, "references", "doc.md")) }],
        grants: [grant],
      },
      {
        name: "sym-file-skill",
        file: pathToFileURL(join(symFileDir, "SKILL.md")),
        grants: [grant],
      },
      {
        name: "sym-res-skill",
        file: pathToFileURL(join(symResDir, "SKILL.md")),
        resources: [{ path: "references/doc.md", file: pathToFileURL(join(symResDir, "references", "doc.md")) }],
        grants: [grant],
      },
    ]]);
    let provider;
    catPlugin.activate({
      require: () => ({ loadSkill: async (_n, md) => ({ content: md }) }),
      contribute: (_s, p) => { provider = p; },
    });
    const scope = { botId: "b1", userId: "u1", appId: null, groupId: null, conversationId: "c1", runId: "r1" };
    const defs = provider.definitions(scope);
    assert.equal(defs.length, 1);
    assert.deepEqual(defs[0].definition.parameters.properties.name.enum, ["valid-skill"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
