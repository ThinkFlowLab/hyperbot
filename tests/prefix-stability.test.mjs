import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../apps/chat/test/advanced-product-native-fixture.mjs";
import { skillFixture } from "./support/skills.mjs";

test("a refreshed Skill changes the next prefix but cannot execute under its old binding", { timeout: 45_000 }, async t => {
  let bot, file;
  const prefixes = [];
  const results = [];
  const { client } = await nativeProduct(t, async body => {
    prefixes.push(JSON.stringify([body.messages.filter(m => m.role === "system"), body.tools]));
    const turn = modelTurn(body);
    if (prefixes.length === 1) {
      await writeFile(file, "---\nname: status-report\ndescription: Updated instructions.\n---\nPRIVATE-NEW-BODY");
      return turn.call("old-binding", "read_skill", { name: "status-report" });
    }
    results.push(turn.results);
    return answer("Done.");
  }, {
    async configure({ directory }) {
      const fixture = await skillFixture(directory, "original");
      bot = fixture.allowed;
      file = join(directory, "SKILL.md");
      return { HYPERBOT_DB: fixture.database, HYPERBOT_PROFILE: fixture.profile };
    },
  });
  const ask = async () => {
    const run = await client.createRun(bot.id, "Give me a status report.", randomUUID());
    assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output, "Done.");
  };
  await ask();
  assert.equal(prefixes.length, 2);
  assert.match(prefixes[0], /Provide the single required output/);
  assert.equal(prefixes[1], prefixes[0]);
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE-NEW-BODY/);
  assert.match(JSON.stringify(results), /unavailable|denied|invalid/i);
  await ask();
  assert.match(prefixes[2], /Updated instructions/);
  assert.notEqual(prefixes[2], prefixes[0]);
});

test("prefix diagnostics count retried declarations and exclude volatile context and other runs", async () => {
  const { Sqlite } = await import("../packages/persistence/dist/database.js");
  const { prefixInvalidations } = await import("../packages/persistence/dist/run-diagnostics.js");
  const db = new Sqlite(":memory:");
  try {
    db.exec("CREATE TABLE agent_requests(run_id TEXT, attempt INTEGER, body TEXT)");
    const insert = db.prepare("INSERT INTO agent_requests VALUES (?, ?, ?)");
    const request = { bot: { instructions: "fixed" }, tools: [{ name: "read" }] };
    insert.run("a", 0, JSON.stringify(request));
    insert.run("b", 0, JSON.stringify({ bot: { instructions: "other" } }));
    insert.run("a", 1, JSON.stringify({ ...request, input: "again", memories: ["new"] }));
    insert.run("a", 2, JSON.stringify({ ...request, tools: [] }));
    insert.run("a", 3, JSON.stringify(request));
    assert.deepEqual([0, 1, 2, 3].map(attempt => prefixInvalidations(db, "a", attempt)), [0, 0, 1, 2]);
  } finally { db.close(); }
});
