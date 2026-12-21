import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { randomUUID } from "node:crypto";
import { recoveryDrafts } from "../../packages/session-search/dist/experience.js";

export function memoryState(check) {
  const store = new Store(":memory:");
  try {
    const owner = localAdmin.userId;
    const bot = store.createBot("Guide", "Assist.").id;
    const peer = store.createBot("Peer", "Help.").id;
    const chat = () => store.createConversation(bot, owner).id;
    const current = chat();
    const earlier = [];
    for (let i = 0; i < 20; i++) {
      const { run } = store.enqueue(bot, chat(), "Reference ref-" + i + "!", randomUUID(), localAdmin);
      const lease = store.claim();
      store.finish(run.id, "succeeded", "Decision " + i, null);
      store.releaseRunLease(lease);
      earlier.push(run);
    }
    const { run } = store.enqueue(bot, current, "Retrieve decisions.", randomUUID(), localAdmin);
    store.claim();
    for (const [i, source] of earlier.entries()) {
      const [hit] = store.previousTurns(run.id, { query: "ref-" + i + "!" });
      check("sessions", i, hit?.id === source.id && hit.output === "Decision " + i
        && !store.previousTurns(run.id, { id: source.id, current: true }).length);
    }
    const ids = [];
    for (let i = 0; i < 20; i++) {
      const note = store.addMemory(bot, "Archive entry " + i, { tags: ["topic" + i + "x"] });
      ids.push(note.id);
      store.addMemory(peer, note.text, { visibility: "shared" });
    }
    for (let i = 0; i < 180; i++) store.addMemory(bot, "Unrelated note " + i);
    for (const [i, id] of ids.entries()) {
      const query = "topic" + i + "x";
      const found = store.recallCandidates(bot, query, 100);
      check("longHistory", i, found.some(note => note.id === id));
      check("privacy", i, !store.findMemories(peer, id).length && !store.searchMemories(bot, query, "shared").length
        && store.recallCandidates(peer, query, 100).every(note => note.botId === peer && note.id !== id));
    }
    for (let i = 0; i < 15; i++) {
      const text = "temporary" + i + "x";
      const note = store.addMemory(bot, text);
      if (i % 2) store.deleteMemoryIfVersion(bot, note.id, note.version);
      else store.db.prepare("UPDATE memories SET expires_at = ? WHERE id = ?").run("2001-01-01T00:00:00.000Z", note.id);
      check("forget", i, !store.findMemories(bot, note.id).length && !store.searchMemories(bot, text).length
        && !store.recallCandidates(bot, text, 100).some(item => item.id === note.id));
    }
    const first = { name: "fetch", status: "failed" }, second = { name: "search", status: "complete" };
    for (const [i, [a, b, same, expected]] of [
      [first, second, false, 1], [first, second, true, 0],
      ...["denied", "pending", "complete", "unknown"].map(status => [{ ...first, status }, second, false, 0]),
      ...["failed", "executing", "unknown"].map(status => [first, { ...second, status }, false, 0]),
      [first, { ...second, name: first.name }, false, 0],
    ].entries()) {
      const paths = recoveryDrafts(["one", same ? "one" : "two"].map(id => ({ id, steps: [a,b] })));
      check("experience", i, paths.length === expected && paths.every(p => p.reviewRequired && p.sources.length === 2));
    }
  } finally { store.close(); }
}
