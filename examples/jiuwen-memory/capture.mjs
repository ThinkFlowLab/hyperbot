import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentServices } from "../../packages/core/dist/index.js";
import { AgentCoreMemoryCapture } from "../../packages/agent-core/dist/memory-capture.js";

const script = fileURLToPath(new URL("./capture.py", import.meta.url));
const python = fileURLToPath(new URL("../../.venv-jiuwen/bin/python", import.meta.url));

async function invoke(input, signal, grant) {
  signal?.throwIfAborted();
  const key = process.env.LLMBOTS_API_KEY;
  if (!grant || grant.modelConnection || !key) throw new Error("Missing local capture model or budget");
  const env = Object.fromEntries(["PATH", "SYSTEMROOT", "SSL_CERT_FILE", "HTTPS_PROXY", "NO_PROXY"]
    .filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const child = spawn(process.env.HYPERBOT_JIUWEN_PYTHON || python, ["-I", "-X", "utf8", script],
    { env, signal, stdio: ["pipe", "pipe", "ignore"] });
  const result = await new Promise((resolve, reject) => {
    let output = "";
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.on("close", code => {
      if (code !== 0) return reject(new Error("Jiuwen capture failed"));
      try { resolve(JSON.parse(output)); } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify({ ...input, key, grant, model: "deepseek-flash",
      url: "https://api-4-agent-ci-infra.llmbots.co/v1/chat/completions" }));
  });
  signal?.throwIfAborted();
  return result;
}

export function capturePlugin(personal, group) {
  const version = "sdk-1-" + Number(personal) + Number(group);
  return { id: "bot-memory-capture", version, provides: [agentServices.memoryCapture], requires: [agentServices.runtime],
    activate(host) {
      if (!process.env.LLMBOTS_API_KEY) throw new Error("Jiuwen capture requires LLMBOTS_API_KEY");
      const native = new AgentCoreMemoryCapture(host.require(agentServices.runtime));
      const extract = group => async (message, signal, model, grant, onTags) => {
        const rows = message.split("\n");
        const selected = await invoke({ rows, group }, signal, grant);
        return selected.map(({ i, tags }) => {
          if (!Number.isInteger(i) || !rows[i]) throw new Error("Invalid evidence");
          onTags?.(rows[i], tags.filter(t => typeof t === "string" && t !== "extracted"));
          return rows[i];
        });
      };
      async function review(text, existing, signal, model, grant) {
        const result = await invoke({ text, existing }, signal, grant);
        if (!["skip", "add", "replace"].includes(result.kind)
          || (result.kind === "replace" && !Number.isInteger(result.index))) throw new Error("Invalid review");
        return result;
      }
      host.provide(agentServices.memoryCapture, {
        id: "jiuwen-capture", version,
        extract: personal ? extract(false) : native.extract.bind(native),
        review: personal ? review : native.review,
        ...(group ? { extractGroup: extract(true), reviewGroup: review }
          : { extractGroup: native.extractGroup, reviewGroup: native.reviewGroup }),
      });
    } };
}
