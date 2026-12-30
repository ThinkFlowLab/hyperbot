import { codexImages } from "./codex-images.js";
import type { Activity } from "./harness-stream.js";

// Codex exec --json only reports completed messages. The bundled app-server
// speaks newline-delimited JSON-RPC on stdio and exposes real text deltas.
export function codexStream(cwd: string, prompt: string, images: string[], persistent: boolean,
                            resume: string | undefined, emit: (delta: string) => void, servers: object = {},
                            activity?: Activity, next?: () => void) {
  const generated = codexImages();
  let threadId: string | undefined, turnId: string | undefined, itemId: string | undefined;
  let answer = "", complete = false, awaiting = 1;
  let write: (line: string) => void;
  let finish: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const send = (method: string, id?: number, params?: object) => write(JSON.stringify({ method, id, params }) + "\n");
  function startTurn() {
    awaiting = 3;
    send("turn/start", 3, { threadId, input: [
      ...images.map(path => ({ type: "localImage", path })), { type: "text", text: prompt, text_elements: [] },
    ] });
  }
  return {
    start(input: (line: string) => void, connected = false) {
      write = input;
      if (connected && resume) {
        threadId = resume;
        startTurn();
      } else send("initialize", 1, { clientInfo: { name: "hyperbot", title: "Hyperbot", version: "1" } });
      return done;
    },
    line(line: string) {
      const { id, method, result, params, error } = JSON.parse(line);
      if (complete) return;
      // No server-initiated requests (approvals, tools or user input).
      if (error || (method && id != null)) throw new Error();
      if (id != null && id !== awaiting) return;
      if (id === 1 && result) {
        awaiting = 2;
        send("initialized");
        send(resume ? "thread/resume" : "thread/start", 2, {
          cwd, approvalPolicy: "never", sandbox: "read-only",
          config: Object.fromEntries(Object.entries(servers).map(([name, value]) => ["mcp_servers." + name, value])),
          ...(resume ? { threadId: resume, excludeTurns: true } : { ephemeral: !persistent }),
        });
      } else if (id === 2) {
        threadId = result?.thread?.id;
        if (!threadId || (resume && threadId !== resume)) throw new Error();
        startTurn();
      } else if (id === 3) {
        awaiting = 0;
        turnId = result?.turn?.id;
        if (!turnId) throw new Error();
        activity?.("working");
      } else if (threadId && turnId && params?.threadId === threadId) {
        if (method === "turn/completed" && params.turn?.id === turnId) {
          if (params.turn.status !== "completed") throw new Error();
          for (const item of params.turn.items ?? []) {
            if (item?.type === "imageGeneration") generated.add(item);
          }
          complete = true;
          finish();
        } else if (params.turnId === turnId) {
          const item = params.item;
          if (method === "item/completed" && item?.type === "imageGeneration") generated.add(item);
          if (method === "item/started") {
            if (item?.type === "reasoning") activity?.("thinking");
            if (item?.type === "plan") activity?.("planning");
            if (item?.type === "webSearch") activity?.("searching");
            if (item?.type === "commandExecution") activity?.("command");
            if (item?.type === "agentMessage") {
              next?.();
              itemId = item.phase === "commentary" ? undefined : item.id;
            }
          }
          if (method === "turn/plan/updated") activity?.("planning");
          if (method === "error" && params.willRetry === true) activity?.("retrying");
          if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") activity?.("thinking");
          if (method === "item/completed" && ["webSearch", "commandExecution"].includes(item?.type)) activity?.("working");
          if (method === "item/agentMessage/delta" && itemId && itemId === params.itemId) emit(params.delta);
          if (method === "item/completed" && item?.type === "agentMessage" && item.phase !== "commentary")
            answer = item.text;
        }
      }
    },
    result() {
      if (complete && typeof answer === "string" && (answer.trim() || generated.count)) {
        return { output: answer.trim() || "Image attached.", sessionId: threadId, generated };
      }
    },
  };
}
