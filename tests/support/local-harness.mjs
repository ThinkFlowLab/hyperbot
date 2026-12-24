import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { spawnApi, spawnWorker, testDirectory } from "./process.mjs";

// Real acpx process and ACP transport, no model account or user configuration.
export async function installAdapters(dir) {
  const adapters = ["codex-acp", "claude-agent-acp"];
  for (const adapter of adapters) await writeFile(join(dir, adapter), `#!${process.execPath}
const readline = require("node:readline");
const send = data => console.log(JSON.stringify({ jsonrpc: "2.0", ...data }));
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize" && (params.clientCapabilities?.terminal || params.clientCapabilities?.fs?.readTextFile
    || params.clientCapabilities?.fs?.writeTextFile)) process.exit(4);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new" && "${adapter}" === "codex-acp") {
    const config = JSON.parse(process.env.CODEX_CONFIG);
    if (!params._meta?.codex?.ephemeral || config.memories.use_memories || config.memories.generate_memories) process.exit(5);
  }
  if (method === "session/new" && "${adapter}" === "claude-agent-acp" && process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== "1") process.exit(6);
  if (method === "session/new") return send({ id, result: { sessionId: "isolated" } });
  if (method !== "session/prompt") return;
  const { bot, input, history, groupHistory, memories } = JSON.parse(params.prompt[0].text.split("\\n").at(-1));
  if (process.env.HYPERBOT_API_TOKEN || process.env.HYPERBOT_WORKER_TOKEN) process.exit(3);
  if (input === "fail") { console.error("PRIVATE-DIAGNOSTIC"); process.exit(1); }
  if (input === "wait") { require("node:fs").writeFileSync(process.env.HOME + "/started", String(process.pid)); return; }
  const text = input.startsWith("probe ") ? JSON.stringify(memories) : input === "large" ? "x".repeat(300000) : ["${adapter}", bot.name, bot.instructions, input, history.map(t => t.input), (groupHistory ?? []).map(m => m.text)].join("|");
  send({ method: "session/update", params: { sessionId: "isolated",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  send({ id, result: { stopReason: "end_turn" } });
});
`, { mode: 0o700 });
}

export async function harnessHost(t, model) {
  const dir = await testDirectory(t, "hyperbot-acpx-");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  await installAdapters(dir);
  const worker = model ? await spawnWorker(t, tokens.worker, model) : { address: "http://127.0.0.1:1" };
  async function start(selection = "codex,claude") {
    const server = await spawnApi(t, worker, tokens, join(dir, "state.sqlite"), {
      HYPERBOT_PROFILE: "application", HOME: dir, PATH: dir + ":" + dirname(process.execPath), HYPERBOT_LOCAL_HARNESSES: selection,
      HYPERBOT_DOCKER_COMMAND: "no-docker", HYPERBOT_LOG_LEVEL: "warn",
    });
    return { ...server, client: new HyperbotClient(server.address, tokens.api) };
  }
  return { dir, start, credential: tokens.api };
}
