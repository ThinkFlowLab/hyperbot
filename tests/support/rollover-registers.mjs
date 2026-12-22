import { nativeWindowPlugin } from "../../packages/agent-core/dist/index.js";
import { toolServices } from "../../packages/core/dist/index.js";

// Already persisted tool results must exercise Core's rollover, not the
// inline preview trimmer. A reopened register eventually returns only its heading.
const padding = Array.from({ length: 7700 }, (_, i) => String.fromCodePoint(0x5200 + i % 6000)).join("");
const layer = "<persisted-output> " + padding + "</persisted-output>";
const registers = {
  id: "acceptance-records", version: "1", contributes: [toolServices.registered],
  activate(host) {
    const reads = new Map();
    host.contribute(toolServices.registered, {
      definitions: () => ["read_file", "list_files"].map(name => ({
        name, version: "1", effect: "read",
        description: name === "read_file" ? "Read initial contracts and the follow-up key." : "Read follow-up register using the key from the initial register.",
        parameters: name === "read_file" ? { type: "object", additionalProperties: false } : {
          type: "object", required: ["key"], properties: { key: { const: "Q-936" } }, additionalProperties: false },
      })),
      async execute(name, _parameters, context) {
        const heading = name === "read_file" ? "Follow-up key Q-936. Order A14 is 950 GBP. " : "Order A14 has signed approval S-48. ";
        const scope = context.runId + ":" + name;
        const previous = reads.get(scope) ?? 0;
        reads.set(scope, previous + 1);
        return { content: heading + (previous >= 2 ? "" : layer) };
      },
    });
  },
};

export default {
  apiVersion: 1, id: "rollover-registers", version: "1",
  plugins: [nativeWindowPlugin(5200), registers],
};
