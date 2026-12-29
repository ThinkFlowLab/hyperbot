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
if (cli === "codex" && args.join(" ") === "login status") {
  console.error("Not logged in");
  process.exitCode = 1;
  return;
}
if (cli === "claude" && args.join(" ") === "auth status --json") {
  console.log(JSON.stringify({ loggedIn: true, email: "private@example.test" }));
  return;
}
if (cli === "codex" && args[0] === "app-server") {
  console.error("unrecognized subcommand 'app-server'");
  process.exit(2);
}
if (cli === "codex" && process.env.CODEX_HOME !== process.cwd() + "/.hyperbot-codex") process.exit(4);
if (cli === "codex" && !["exec", "--skip-git-repo-check", "read-only", "memories.use_memories=false",
    "memories.generate_memories=false", "-"].every(flag => args.includes(flag))) process.exit(4);
if (cli === "claude" && (!args.includes("--print") || !["--no-session-persistence", "--resume", "--session-id"].some(flag => args.includes(flag)) ||
    args[args.indexOf("--tools") + 1] !== "" || process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== "1")) process.exit(5);
if (cli === "gemini" && (!args.includes("--skip-trust") || !args.includes("--extensions=none") ||
    !args.some(arg => arg.startsWith("--allowed-mcp-server-names=hyperbot-disabled-")) ||
    !fs.readFileSync(args[args.indexOf("--admin-policy") + 1], "utf8").includes('decision = "deny"'))) process.exit(7);
if (cli === "copilot" && (args.includes("-p") || args.includes("--prompt") || !args.includes("--silent") ||
    process.env.COPILOT_ALLOW_PROCESS_SPAWN !== "0")) process.exit(8);
if (cli === "opencode" && (process.env.XDG_CONFIG_HOME !== process.cwd() || !args.includes("--pure") ||
    process.env.OPENCODE_CONFIG_CONTENT.includes("decoy"))) process.exit(8);
if (cli === "copilot" && fs.existsSync(process.env.HOME + "/.copilot/mcp-config.json") &&
    args[args.indexOf("--disable-mcp-server") + 1] !== "decoy") process.exit(8);
const persistent = cli === "pi" && args.includes("rpc") || cli === "claude" && args.includes("--input-format");
if (persistent) {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const event = JSON.parse(line);
    if (cli === "pi") console.log(JSON.stringify({ type: "response", id: event.id, success: true }));
    answer(cli === "pi" ? event.message : event.message.content.at(-1).text);
  });
} else answer(fs.readFileSync(0, "utf8"));
function answer(prompt) {
const marker = /^Reply with exactly (OK-[a-f0-9]{8}) and nothing else[.] Do not use tools[.]$/.exec(prompt);
if (marker && cli === "claude" && args.includes("--no-session-persistence")) {
  if (!persistent) process.exit(12);
  fs.appendFileSync(process.env.HOME + "/checks", "reply\\n");
  setTimeout(() => console.log(JSON.stringify({ type: "result", subtype: "success", result: marker[1] })), 150);
  return;
}
const { bot, input, history, groupHistory, memories, files } = JSON.parse(prompt.split("\\n").at(-1));
if (args.some(arg => arg.includes(input))) process.exit(6);
if (input === "fail") { console.error("PRIVATE-DIAGNOSTIC"); process.exit(1); }
if (input === "wait") { fs.writeFileSync(process.env.HOME + "/started", String(process.pid)); setInterval(() => {}, 1000); }
else if (input === "malformed") console.log("PRIVATE-DIAGNOSTIC");
else {
  const resumeFlag = { codex: "resume", claude: "--resume", gemini: "--resume", opencode: "--session",
    "cursor-agent": "--resume", pi: "--session-id", copilot: "--session-id" }[cli];
  const sessionId = args.includes(resumeFlag) ? args[args.indexOf(resumeFlag)+1] : require("node:crypto").randomUUID();
  if (input === "inspect-thread") {
    if (cli === "codex") console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
    if (cli === "opencode") console.log(JSON.stringify({ type: "step_start", sessionID: sessionId }));
    if (cli === "cursor-agent") console.log(JSON.stringify({ type: "system", session_id: sessionId }));
  }
  const photo = args[args.indexOf("--image")+1];
  if (input === "inspect-photo" && (!args.includes("--image") || fs.readFileSync(photo)[0] !== 137 ||
      require("node:path").dirname(photo) !== process.cwd() || photo.includes("photo.png"))) process.exit(9);
  const text = input === "inspect-process" ? String(process.pid) : input === "inspect-photo" ? photo : input === "inspect-thread" ? JSON.stringify({ cwd: process.cwd(), sessionId: args.includes("--session-id")
      ? args[args.indexOf("--session-id")+1] : sessionId, history: history.length })
    : input === "export" || input === "unsafe" ? JSON.stringify({ reply: "Saved report", hyperbotFiles: [
      { name: input === "unsafe" ? "../escape.md" : "Report.md", text: files?.map(f => f.text).join("|") ?? "generated" }] })
    : input.startsWith("probe ") ? JSON.stringify(memories) : input === "large" ? "x".repeat(300000)
    : [cli, bot.name, bot.instructions, input, history.map(t => t.input), (groupHistory ?? []).map(m => m.text)].join("|");
  if (cli === "codex" && args.includes("--json"))
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  else if (["claude", "cursor-agent"].includes(cli) && args.includes("stream-json"))
    console.log(JSON.stringify({ type: "result", subtype: "success", result: text }));
  else if (cli === "gemini" && args.includes("stream-json"))
    for (const content of [text.slice(0, 3), text.slice(3)])
      console.log(JSON.stringify({ type: "message", role: "assistant", delta: true, content }));
  else if (cli === "pi" && (persistent || args.includes("json"))) {
    console.log(JSON.stringify({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", content: [{ type: "text", text }] }] }));
    if (persistent) console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  }
  else if (cli === "opencode" && args[0] === "run") {
    console.log(JSON.stringify({ type: "reasoning", part: { text: "hidden" } }));
    console.log(JSON.stringify({ type: "text", part: { text } }));
  } else if (cli === "copilot") console.log(JSON.stringify({ type: "assistant.message", data: { content: text } }));
  else console.log(text);
  if (input === "broken") console.log(JSON.stringify({ type: "error" }));
}
}
`, { mode: 0o700 });
}

export async function harnessHost(t, model) {
  const dir = await testDirectory(t, "hyperbot-cli-");
  const tokens = { api: randomUUID(), worker: randomUUID() };
  await installClis(dir);
  const worker = model ? await spawnWorker(t, tokens.worker, model) : { address: "http://127.0.0.1:1" };
  async function start(selection = "codex,claude", extra = {}) {
    const server = await spawnApi(t, worker, tokens, join(dir, "state.sqlite"), {
      HYPERBOT_PROFILE: "application", AWS_SECRET_ACCESS_KEY: "fixture-private", HOME: dir, CODEX_HOME: join(dir, ".codex"), CLAUDE_CONFIG_DIR: join(dir, ".claude"), PATH: dir + ":" + dirname(process.execPath), HYPERBOT_LOCAL_HARNESSES: selection,
      HYPERBOT_DOCKER_COMMAND: "no-docker", HYPERBOT_LOG_LEVEL: "warn", ...extra,
    });
    return { ...server, client: new HyperbotClient(server.address, tokens.api) };
  }
  return { dir, start, credential: tokens.api };
}
