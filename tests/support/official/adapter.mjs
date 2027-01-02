import { createServer } from "node:http";
import { runHookServices, toolServices } from "../../../packages/core/dist/index.js";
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
    { id: "official-bridge", version: "1", contributes: [toolServices.scoped, runHookServices.policies], activate(host) {
      // Keep simulator writes in the graded workspace, even when the host
      // also has a default shell or sandbox available.
      host.contribute(runHookServices.policies, (_scope, names) => ({
        deniedTools: names.filter(name => !["benchmark_action", "report_progress", "read_tool_result"].includes(name)),
      }));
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

// Polls may overlap or return a bounded tail. Coalesced updates reuse the sequence. Retain each observed timestamp.
export function progressTiming(start) {
  const timestamps = new Set();
  return {
    observe(updates = []) {
      for (const { kind, at } of updates) {
        const time = Date.parse(at);
        if (kind !== "checkin" && time >= start) timestamps.add(time);
      }
    },
    finish(end) {
      const times = [...timestamps.values()].filter(time => time <= end).sort((a, b) => a - b);
      let previous = start, longestSilenceMs = 0;
      for (const time of [...times, end]) {
        longestSilenceMs = Math.max(longestSilenceMs, time - previous);
        previous = time;
      }
      return { progress: !!times.length, updates: times.length, longestSilenceMs,
        ...(times.length && { firstProgressMs: times[0] - start }) };
    },
  };
}

export function simulatorServer(token, active) {
  return createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== token) return res.writeHead(403).end();
      let data = "";
      for await (const chunk of req) data += chunk;
      const { botId, command } = JSON.parse(data);
      const value = await active.get(botId)({ command });
      // The execution host bounds stored results and supplies read_tool_result cursors.
      res.end(String(value));
    } catch { res.writeHead(503).end(); }
  });
}
