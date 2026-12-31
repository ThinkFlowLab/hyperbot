import test from "node:test";
import assert from "node:assert/strict";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { testDirectory } from "../support/process.mjs";
import { CapabilityPacks } from "../../packages/platform/dist/index.js";
import { agentServices, toolServices } from "../../packages/core/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";
import { mcpPlugin } from "../../packages/mcp/dist/index.js";
import { skillCatalogPlugin } from "../../packages/skills/dist/index.js";

test("a mixed pack selects only original grants and forgets deleted references", async t => {
  const skill = { kind: "skill", id: "archive" }, mcp = { kind: "mcp", id: "archive" };
  const packs = new CapabilityPacks([skill, mcp]);
  packs.define("research", [skill, mcp]);
  packs.define("shared", [skill]);
  const grants = [{ botId: "one", userId: "owner", groupId: "room" }, { botId: "two", userId: "owner" }];
  const scope = { botId: "one", userId: "owner", appId: null, groupId: "room" };
  const tool = { name: "save", effect: "write", grants };
  const file = pathToFileURL(join(await realpath(await testDirectory(t, "pack-")), "SKILL.md"));
  await writeFile(file, "---\nname: archive\ndescription: Use archive\n---\nGuide");
  const document = { name: "archive", grants, file };
  assert.equal(packs.select(mcp, tool), undefined);
  packs.attach("one", "research");
  packs.attach("unknown", "research");
  const selected = packs.select(mcp, tool);
  assert.deepEqual(selected.grants, [grants[0]]);
  assert.equal(tool.grants.length, 2);
  const skills = () => [packs.select(skill, document)].filter(Boolean);
  const plugins = await activatePlugins([
    { id: "fixture", version: "1", provides: [agentServices.runtime], activate(host) {
      host.provide(agentServices.runtime, { loadSkill: async (_name, text) => ({ content: text }), discoverMcp: async () => [
        { name: "save", description: "Save", revision: "a", parameters: { type: "object" } },
      ], invokeMcp: async () => assert.fail("out-of-scope invocation") });
    } },
    skillCatalogPlugin([skills]),
    mcpPlugin([{ name: "storage", url: "https://example.test", tools: [selected] }]),
  ]);
  t.after(() => plugins.close());
  const offers = s => plugins.collect(toolServices.scoped).flatMap(({ value }) => value.definitions(s));
  assert.deepEqual(offers(scope).map(o => o.definition.name).sort(), ["mcp_storage_save", "read_skill"]);
  assert.equal(offers(scope).find(o => o.definition.name === "mcp_storage_save").definition.effect, "write");
  for (const change of [{ userId: "guest" }, { groupId: null }, { botId: "two" }, { triggerSource: "schedule" }]) {
    assert.deepEqual(offers({ ...scope, ...change }), []);
  }
  packs.attach("one", "shared");
  packs.detach("one", "research");
  assert.equal(packs.select(mcp, tool), undefined);
  assert.equal(skills().length, 1);
  packs.attach("one", "research");
  packs.sync([mcp]);
  assert.equal(skills().length, 0);
  assert.deepEqual(offers(scope).map(o => o.definition.name), ["mcp_storage_save"]);
  assert.throws(() => packs.attach("one", "shared"));
  packs.sync([mcp, skill]);
  assert.equal(skills().length, 0);
  assert.deepEqual(offers(scope).map(o => o.definition.name), ["mcp_storage_save"]);
  assert.throws(() => packs.define("research", [{ kind: "mcp", id: "missing" }]));
  assert.deepEqual(packs.select(mcp, tool), selected);
  packs.sync([]);
  assert.equal(packs.select(mcp, tool), undefined);
});
