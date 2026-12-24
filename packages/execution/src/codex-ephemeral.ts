// acpx exec does not forward Codex's session/new extension. Request an ephemeral
// thread so codex-acp also skips its independent, memory-enabled title thread.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const [command, ...args] = process.argv.slice(2);
const adapter = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"] });
adapter.once("error", () => process.exit(1));
adapter.once("exit", code => process.exit(code ?? 1));
adapter.stdin.on("error", () => adapter.kill());
process.once("SIGTERM", () => adapter.kill());

async function* requests() {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const message = JSON.parse(line);
    if (message.method === "session/new") {
      const meta = message.params._meta ??= {};
      meta.codex = { ...meta.codex, ephemeral: true };
      yield JSON.stringify(message) + "\n";
    } else yield line + "\n";
  }
}
Readable.from(requests()).pipe(adapter.stdin);
