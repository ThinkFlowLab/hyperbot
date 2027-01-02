import { createServer } from "node:http";
import { runHookServices, toolServices } from "../../../packages/core/dist/index.js";
import { nativeToolIterationsPlugin, nativeFinalizationPlugin, nativeContinuationRoundsPlugin } from "../../../packages/agent-core/dist/index.js";

// The simulator owns the operation deadline. The host needs time to receive
// the result before classifying a slow write as having an unknown outcome.
export const simulatorDeadlineMs = 180_000;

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
        timeoutMs: () => simulatorDeadlineMs + 5_000,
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
  const milestones = new Set(), checkins = new Set();
  return {
    observe(updates = []) {
      for (const { kind, at } of updates) {
        const time = Date.parse(at);
        if (time >= start) (kind === "checkin" ? checkins : milestones).add(time);
      }
    },
    finish(end, db, runId) {
      function measure(timestamps) {
        const times = [...timestamps].filter(time => time <= end).sort((a, b) => a - b);
        let previous = start, gap = 0;
        for (const time of [...times, end]) {
          gap = Math.max(gap, time - previous);
          previous = time;
        }
        return { count: times.length, gap, first: times[0] - start };
      }
      const work = measure(milestones);
      const updates = new Set([...milestones, ...checkins]);
      const progressGap = measure(updates).gap;
      // Match the check-in scheduler. Never load the text or count it as a milestone.
      const stream = new Set();
      if (db) {
        for (const { at } of db.prepare(`SELECT at FROM events WHERE run_id = ?
            AND kind = 'run.output_changed' AND json_extract(payload, '$.delta') IS NOT NULL`).iterate(runId)) {
          const time = Date.parse(at);
          if (time >= start && time <= end) stream.add(time);
        }
      }
      const visible = measure(new Set([...updates, ...stream]));
      return { progress: work.count > 0, updates: work.count, longestSilenceMs: work.gap,
        ...(work.count && { firstProgressMs: work.first }),
        ...(db && { streamUpdates: stream.size, longestProgressGapMs: progressGap }),
        checkins: measure(checkins).count, longestVisibleGapMs: visible.gap,
        ...(visible.count && { firstVisibleMs: visible.first }) };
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
