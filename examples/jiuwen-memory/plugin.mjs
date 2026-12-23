import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { agentServices } from "../../packages/core/dist/index.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/index.js";
import { inAudience } from "../../packages/memory/dist/index.js";
import { persistenceServices } from "../../packages/persistence/dist/ports.js";

const script = fileURLToPath(new URL("./index.py", import.meta.url));
const python = fileURLToPath(new URL("../../.venv-jiuwen/bin/python", import.meta.url));

export async function openIndex(host, entry = script, durable = false, observe, invalidate) {
  const bge = process.env.HYPERBOT_JIUWEN_BGE_PATH;
  const child = spawn(process.env.HYPERBOT_JIUWEN_PYTHON || python, ["-I", "-X", "utf8", entry], {
    stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
      ...(bge && { HYPERBOT_JIUWEN_BGE_PATH: bge, TOKENIZERS_PARALLELISM: "false" }) },
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise(resolve => child.once("close", resolve));
  let failed = false;
  function stop() {
    if (failed) return;
    failed = true;
    invalidate?.();
    child.kill(invalidate ? "SIGKILL" : "SIGTERM");
  }
  child.once("close", () => { if (!failed) invalidate?.(); failed = true; });
  child.on("error", stop);
  child.stdin.on("error", stop);
  host.onDispose(async () => {
    failed = true;
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    await closed;
    clearTimeout(timer);
  });
  const startup = setTimeout(stop, bge ? 90_000 : 20000);
  try {
    const { value } = await lines.next();
    if (!value || !JSON.parse(value).ready) throw new Error("Missing ready signal");
  } catch (cause) {
    throw new Error("Cannot start JiuwenMemory. Check HYPERBOT_JIUWEN_PYTHON and requirements.txt", { cause });
  } finally { clearTimeout(startup); }

  // One response per request, including cancelled requests. Never give a late reply to another Bot.
  let tail = Promise.resolve();
  let pending = 0;
  return async (payload, signal) => {
    if (failed || pending >= 8) throw new Error("JiuwenMemory unavailable");
    pending++;
    const task = tail.then(async () => {
      signal.throwIfAborted();
      if (failed) throw new Error("JiuwenMemory stopped");
      // A disposable history snapshot can be killed. A durable writer must drain its own reply.
      if (invalidate) signal.addEventListener("abort", stop, { once: true });
      const timeout = setTimeout(stop, invalidate ? 20_000 : payload.notes ? (bge ? 900_000 : 120_000) : bge ? 60_000 : 5000);
      try {
        child.stdin.write(JSON.stringify(payload) + "\n");
        const { value } = await lines.next();
        if (!value) throw new Error("JiuwenMemory stopped");
        const reply = JSON.parse(value);
        const { hits, result, error } = reply;
        observe?.(reply);
        if (error) throw new Error("JiuwenMemory operation failed");
        if (durable) {
          if (!Array.isArray(result) || result.length > 20 || result.some(r => !r || typeof r.id !== "string"
            || typeof r.botId !== "string" || !Number.isInteger(r.version))) throw new Error("Invalid JiuwenMemory references");
          signal.throwIfAborted();
          return result;
        }
        if (!Array.isArray(hits) || hits.length > 5 || hits.some(i =>
          !Number.isInteger(i) || i < 0 || i >= payload.texts.length)) throw new Error("Invalid JiuwenMemory reply");
        signal.throwIfAborted();
        return hits;
      } finally {
        clearTimeout(timeout);
        if (invalidate) signal.removeEventListener("abort", stop);
      }
    });
    tail = task.catch(() => {}).finally(() => { pending--; });
    return task;
  };
}

// Scoped Jiuwen results arrive via semanticCandidates. In standalone mode the
// host still needs the ordinary candidate path for its explicit pin policy.
export function jiuwenOnly(semanticCandidates) {
  const pins = candidates => candidates.filter(note => note.pinned).slice(0, 2);
  return {
    preserveSearchPins: true,
    implementation: { id: "jiuwen-memory", version: "1" },
    retrieve: (_, candidates) => pins(candidates).map(note => note.text),
    retrieveIds: (_, candidates) => pins(candidates).map(note => note.id),
    semanticCandidates,
  };
}

export function jiuwenExtension({ hybrid }) {
  const plugin = {
    id: "bot-memory-recall", version: hybrid ? "jiuwen-hybrid-1" : "jiuwen-1",
    provides: [agentServices.memoryRecall],
    requires: hybrid ? [agentServices.runtime, persistenceServices.memories] : [persistenceServices.memories],
    async activate(host) {
      const memories = host.require(persistenceServices.memories);
      const search = await openIndex(host);
      async function semanticCandidates({ botId, groupId, visibility, query, signal }) {
        signal.throwIfAborted();
        // Use the same candidate window as automatic recall, including older full-text hits.
        const candidates = memories.recallCandidates?.(botId, query, 100, visibility, groupId)
          ?? memories.iterateMemories?.(botId, visibility) ?? memories.listMemories(botId, 100, visibility);
        const notes = [];
        for (const note of candidates) {
          if (note.botId === botId && (!visibility || note.visibility === visibility) && inAudience(note, groupId)) {
            notes.push(note);
            if (notes.length === 105) break;
          }
        }
        if (!notes.length) return [];
        const scope = [botId, groupId, visibility];
        const texts = notes.map(note => [note.text, ...note.tags].join("\n"));
        const hits = await search({ scope, texts, query: query.slice(0, 8192) }, signal);
        return hits.map(i => ({ id: notes[i].id, version: notes[i].version }));
      }
      if (!hybrid) return host.provide(agentServices.memoryRecall, jiuwenOnly(semanticCandidates));
      const native = new AgentCoreMemoryRecall(host.require(agentServices.runtime));
      host.provide(agentServices.memoryRecall, {
        implementation: { id: "jiuwen-memory-hybrid", version: "1" },
        retrieve: native.retrieve.bind(native),
        retrieveIds: native.retrieveIds.bind(native),
        semanticCandidates,
      });
    },
  };
  return { apiVersion: 1, id: hybrid ? "jiuwen-memory-hybrid" : "jiuwen-memory",
    version: "1", plugins: [plugin] };
}

export default jiuwenExtension({ hybrid: true });
