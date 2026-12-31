import assert from "node:assert/strict";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { createApi } from "../../packages/http/dist/api.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

async function setup(t, connector) {
  const store = new Store(":memory:");
  const token = "permission-fixture";
  const app = createApi({ store, token, runtime: {}, connector, memories: store,
    compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const admin = new HyperbotClient(base, token);
  const user = await admin.createUser("Owner");
  const client = async (name, scopes, id = user.id) => new HyperbotClient(base,
    await admin.issueAppCredential((await admin.createApplication(name, scopes)).id, id));
  return { admin, store, client, user };
}

test("permissions omit shared data, location values and disabled plugins and follow current grants", async t => {
  const { admin, client } = await setup(t);
  const owner = await client("Owner Chat", ["bots"]);
  const other = await client("Other", ["bots"]);
  const peer = await client("Peer", ["bots"], (await admin.createUser("Peer")).id);
  const { id } = await owner.createBot("Analyst", "private-instructions");
  await owner.setBotTool(id, "ask_user", true);
  await owner.setBotLocation(id, { source: "manual", place: "private-place" });
  assert((await owner.capabilities()).features.includes("permissions"));
  const [snapshot] = await owner.permissions();
  assert.equal(snapshot.botId, id);
  assert.equal(snapshot.location, true);
  assert.equal(snapshot.connections, undefined);
  assert(!JSON.stringify(snapshot).includes("private-"));
  assert.deepEqual(snapshot.tools.find(t => t.name === "ask_user"),
    { name: "ask_user", effect: "user_input", approval: "question" });
  assert.equal((await other.permissions())[0].location, false);
  assert.deepEqual(await peer.permissions(), []);
  await assert.rejects((await client("Groups", ["groups"])).permissions(), { status: 403 });
  await owner.setBotTool(id, "ask_user", false);
  await owner.setBotLocation(id, null);
  const [updated] = await owner.permissions();
  assert(!updated.tools.some(t => t.name === "ask_user"));
  assert.equal(updated.location, false);
});

test("connections require scope, expose only grant metadata and reflect revocation", async t => {
  const { client, user, store } = await setup(t, {});
  const owner = await client("Connected", ["bots", "connections"]);
  const { id } = await owner.createBot("Reader", "Assist.");
  store.connections.saveLink("link", "state", { userId: user.id, appId: null }, "github",
    "private-config", "private-remote", Date.now() + 60000);
  assert(store.connections.activateLink(store.connections.link("state")));
  const [{ id: connectionId }] = store.connections.list(user.id);
  const grant = store.connections.registerGrant(connectionId, id, null,
    { name: "READ", effect: "read", description: "private-description", version: "1", parameters: {} },
    { repository: "private-repository" });
  const [snapshot] = await owner.permissions();
  assert.deepEqual(snapshot.connections, [{ id: grant.id, connectionId, tool: "READ", effect: "read",
    groupId: null, toolkit: "github", constrained: true }]);
  assert.equal((await (await client("Limited", ["bots"])).permissions())[0].connections, undefined);
  await owner.removeConnectionGrant(connectionId, grant.id);
  assert.deepEqual((await owner.permissions())[0].connections, []);
});
