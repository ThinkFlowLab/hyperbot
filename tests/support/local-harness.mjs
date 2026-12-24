import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { spawnApi, spawnWorker, testDirectory } from "./process.mjs";

// Exercise native, noninteractive CLI contracts without model accounts.
export async function installClis(dir, commands = ["codex", "claude"]) {
  for (const command of commands) await writeFile(join(dir, command), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const cli = "${command}";
if (process.env.AWS_SECRET_ACCESS_KEY || process.env.HYPERBOT_API_TOKEN || process.env.HYPERBOT_WORKER_TOKEN || process.env.NODE_OPTIONS) process.exit(3);
if (cli === "codex" && !["exec", "--ephemeral", "--skip-git-repo-check", "read-only", "memories.use_memories=false",
    "memories.generate_memories=false", "-"].every(flag => args.includes(flag))) process.exit(4);
if (cli === "claude" && (!args.includes("--print") || !args.includes("--no-session-persistence") ||
    args[args.indexOf("--tools") + 1] !== "" || process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== "1")) process.exit(5);
if (cli === "gemini" && (!args.includes("--skip-trust") ||
    !fs.readFileSync(args[args.indexOf("--admin-policy") + 1], "utf8").includes('decision = "deny"'))) process.exit(7);
if (cli === "copilot" && (args.includes("-p") || args.includes("--prompt") || !args.includes("--silent") ||
    process.env.COPILOT_ALLOW_PROCESS_SPAWN !== "0")) process.exit(8);
const { bot, input, history, groupHistory, memories } = JSON.parse(fs.readFileSync(0, "utf8").split("\\n").at(-1));
if (args.some(arg => arg.includes(input))) process.exit(6);
if (input === "fail") { console.error("PRIVATE-DIAGNOSTIC"); process.exit(1); }
if (input === "wait") { fs.writeFileSync(process.env.HOME + "/started", String(process.pid)); setInterval(() => {}, 1000); }
else if (input === "malformed") console.log("PRIVATE-DIAGNOSTIC");
else {
  const text = input.startsWith("probe ") ? JSON.stringify(memories) : input === "large" ? "x".repeat(300000)
    : [cli, bot.name, bot.instructions, input, history.map(t => t.input), (groupHistory ?? []).map(m => m.text)].join("|");
  if (cli === "codex" && args.includes("--json"))
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  else if (["claude", "cursor-agent"].includes(cli) && args.includes("stream-json"))
    console.log(JSON.stringify({ type: "result", subtype: "success", result: text }));
  else if (cli === "gemini" && args.includes("stream-json"))
    for (const content of [text.slice(0, 3), text.slice(3)])
      console.log(JSON.stringify({ type: "message", role: "assistant", delta: true, content }));
  else if (cli === "pi" && args.includes("json"))
    console.log(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] }));
  else if (cli === "opencode" && args[0] === "run") {
    console.log(JSON.stringify({ type: "reasoning", part: { text: "hidden" } }));
    console.log(JSON.stringify({ type: "text", part: { text } }));
  } else console.log(text);
  if (input === "broken") console.log(JSON.stringify({ type: "error" }));
}
`, { mode: 0o700 });
}

export async function harnessHost(t, model) {
  const dir = await testDirectory(t, "hyperbot-cli-");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  await installClis(dir);
  const worker = model ? await spawnWorker(t, tokens.worker, model) : { address: "http://127.0.0.1:1" };
  async function start(selection = "codex,claude") {
    const server = await spawnApi(t, worker, tokens, join(dir, "state.sqlite"), {
      HYPERBOT_PROFILE: "application", AWS_SECRET_ACCESS_KEY: "fixture-private", HOME: dir, PATH: dir + ":" + dirname(process.execPath), HYPERBOT_LOCAL_HARNESSES: selection,
      HYPERBOT_DOCKER_COMMAND: "no-docker", HYPERBOT_LOG_LEVEL: "warn",
    });
    return { ...server, client: new HyperbotClient(server.address, tokens.api) };
  }
  return { dir, start, credential: tokens.api };
}
