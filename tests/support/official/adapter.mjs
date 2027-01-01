import { toolServices } from "../../../packages/core/dist/index.js";
import { nativeToolIterationsPlugin, nativeFinalizationPlugin, nativeContinuationRoundsPlugin } from "../../../packages/agent-core/dist/index.js";

// Only this test profile offers the isolated benchmark action. Never forward a
// credential, workspace path or host tool to a task environment.
export function adapter(url, token) {
  const definition = {
    name: "benchmark_action", effect: "write", version: "1", discovery: "eager",
    description: "Perform one action in the isolated task environment using the command format in the task instructions.",
    parameters: { type: "object", required: ["command"], additionalProperties: false, properties: { command: { type: "string" } } },
  };
  return { apiVersion: 1, id: "official-task", version: "1", plugins: [
    nativeToolIterationsPlugin(10), nativeFinalizationPlugin, nativeContinuationRoundsPlugin(3),
    { id: "official-bridge", version: "1", contributes: [toolServices.scoped], activate(host) {
      host.contribute(toolServices.scoped, {
        definitions: () => [{ definition, binding: "official-action" }],
        async execute(_tool, { command }, { botId, signal }) {
          const response = await fetch(url, { method: "POST", headers: { authorization: token },
            body: JSON.stringify({ botId, command }), signal });
          if (!response.ok) throw new Error("Environment unavailable");
          return { content: await response.text() };
        },
      });
    } },
  ] };
}
