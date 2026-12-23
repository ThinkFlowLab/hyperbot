import { fileURLToPath } from "node:url";
import { agentServices } from "../../packages/core/dist/index.js";
import { AgentCoreMemoryRecall } from "../../packages/agent-core/dist/index.js";
import { openIndex } from "./plugin.mjs";

export default {
  apiVersion: 1, id: "jiuwen-collective", version: "1",
  plugins: [{
    id: "bot-memory-recall", version: "jiuwen-group-1",
    provides: [agentServices.memoryRecall], requires: [agentServices.runtime],
    async activate(host) {
      const search = await openIndex(host, fileURLToPath(new URL("./group.py", import.meta.url)));
      const native = new AgentCoreMemoryRecall(host.require(agentServices.runtime));
      host.provide(agentServices.memoryRecall, {
        implementation: { id: "bm25-jiuwen-group", version: "1" },
        retrieve: native.retrieve.bind(native),
        retrieveIds: native.retrieveIds.bind(native),
        rankGroup({ botId, groupId, notes, query, signal }) {
          return search({ botId, groupId, query: query.slice(0, 8192),
            authors: notes.map(note => note.botId),
            texts: notes.map(note => [note.text, ...note.tags].join(" ")) }, signal);
        },
      });
    },
  }],
};
