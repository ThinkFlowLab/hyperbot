import { fileURLToPath } from "node:url";
import { agentServices } from "../../packages/core/dist/index.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/index.js";
import { inAudience } from "../../packages/memory/dist/index.js";
import { persistenceServices } from "../../packages/persistence/dist/ports.js";
import { capturePlugin } from "./capture.mjs";
import { openIndex } from "./plugin.mjs";

function enabled(name) {
  const value = process.env[name] ?? "jiuwen";
  if (!["native", "jiuwen"].includes(value)) throw new Error("Invalid " + name);
  return value === "jiuwen";
}

const personal = enabled("HYPERBOT_PERSONAL_MEMORY");
const group = enabled("HYPERBOT_GROUP_MEMORY");
const bge = process.env.HYPERBOT_JIUWEN_BGE_PATH || null;
const version = "sdk-1-" + Number(personal) + Number(group) + Number(!!bge);

const recall = {
  id: "bot-memory-recall", version,
  provides: [agentServices.memoryRecall],
  requires: [agentServices.runtime, persistenceServices.store, persistenceServices.memories],
  async activate(host) {
    const store = host.require(persistenceServices.store);
    if (store !== host.require(persistenceServices.memories) || !store.memoryProjection) {
      throw new Error("Jiuwen requires the built-in Hyperbot revision journal");
    }
    const sdk = await openIndex(host, fileURLToPath(new URL("./durable.py", import.meta.url)), true);
    const native = new AgentCoreMemoryRecall(host.require(agentServices.runtime));
    let revision, expires = Infinity, syncing;
    async function refresh() {
      if (syncing) await syncing;
      const current = store.memoryRevision();
      if (current === revision && Date.now() < expires) return;
      if (syncing) return refresh();
      const { path, notes } = store.memoryProjection();
      let next = Infinity;
      const rows = [];
      for (const note of notes) {
        const room = note.createdFrom.groupId ?? null;
        if (!(room ? group : personal) || !inAudience(note, room)) continue;
        if (note.expiresAt) next = Math.min(next, Date.parse(note.expiresAt));
        const { id, version, botId, text, tags, visibility } = note;
        rows.push({ id, version, botId, text, tags, visibility, group: room });
      }
      syncing = sdk({ notes: rows, bge, path: path ? path + ".jiuwen" : null }, AbortSignal.timeout(bge ? 900_000 : 120_000));
      try {
        await syncing;
        revision = current;
        expires = next;
      } finally { syncing = undefined; }
    }
    await refresh();
    // Refresh on changes even without a query. Every lookup also waits for pending writes.
    const timer = setInterval(() => {
      if (!syncing) refresh().catch(() => {
        clearInterval(timer);
        console.error("Jiuwen memory sync failed. Restart the host to reconcile the journal.");
      });
    }, 500).unref();
    host.onDispose(async () => { clearInterval(timer); await refresh(); });

    async function search(payload, query, signal) {
      await refresh();
      return sdk({ ...payload, query: query.slice(0, 8192) }, signal);
    }
    async function retrieveIds(query, notes, signal) {
      const pins = notes.filter(n => n.pinned).slice(0, 2).map(n => n.id);
      const local = notes.filter(n => !(n.createdFrom.groupId ? group : personal));
      return [...new Set([...pins, ...await native.retrieveIds(query, local, signal)])];
    }
    host.provide(agentServices.memoryRecall, {
      implementation: { id: "jiuwen-persistent", version },
      preserveSearchPins: true,
      retrieveIds,
      async retrieve(query, notes, signal) {
        const ids = await retrieveIds(query, notes, signal);
        const texts = new Map(notes.map(n => [n.id, n.text]));
        return ids.map(id => texts.get(id));
      },
      async semanticCandidates({ botId, groupId, visibility, query, signal }) {
        const own = personal ? await search({ botId, shared: !!groupId || visibility === "shared" }, query, signal) : [];
        const room = group && groupId ? await search({ group: groupId }, query, signal) : [];
        return [...room, ...own].filter(ref => ref.botId === botId).slice(0, 5);
      },
      ...(group ? { groupReferences: ({ groupId, query, signal }) => search({ group: groupId }, query, signal) }
        : { rankGroup: native.rankGroup.bind(native), groupCandidateSource: native.groupCandidateSource }),
    });
  },
};

export default {
  apiVersion: 1, id: "jiuwen-full", version,
  plugins: personal || group ? [capturePlugin(personal, group), recall] : [],
};
