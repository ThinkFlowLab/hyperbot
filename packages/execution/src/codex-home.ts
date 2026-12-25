import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse, stringify, type TomlTable } from "smol-toml";
import { HarnessFailure, type HarnessSession } from "./harness-types.js";

async function config(file: string) {
  try {
    const text = await readFile(file, "utf8");
    if (text.length > 1024 * 1024) throw new Error();
    return parse(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

// Both app-server and exec need their own config, state DB and session index.
// Only the authorized workspace's rollouts survive cold starts. Never import
// threads from the operator's personal store or copy an OAuth refresh token.
export async function codexHome(env: NodeJS.ProcessEnv, cwd: string, session?: HarnessSession) {
  const source = resolve(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"));
  const home = join(cwd, ".hyperbot-codex");
  try {
    await mkdir(home, { mode: 0o700 });
    // Machine policy is loaded independently of CODEX_HOME. An enforced MCP
    // configuration cannot safely be combined with this private profile.
    for (const path of ["/etc/codex/config.toml", "/etc/codex/managed_config.toml"]) {
      if ((await config(path)).mcp_servers) throw new Error();
    }
    const original = await config(join(source, "config.toml"));
    const profile = typeof original.profile === "string" ? (original.profiles as TomlTable | undefined)?.[original.profile] : undefined;
    const settings: Record<string, unknown> = { ...original, ...(profile && typeof profile === "object" ? profile : {}) };
    const keys = ["model", "model_provider", "model_providers", "model_reasoning_effort", "service_tier",
      "openai_base_url", "cli_auth_credentials_store", "forced_login_method", "forced_chatgpt_workspace_id"];
    const model = Object.fromEntries(keys.filter(key => Object.hasOwn(settings, key)).map(key => [key, settings[key]]));
    await writeFile(join(home, "config.toml"), stringify({ ...model, history: { persistence: "none" } }), { mode: 0o600 });
    const auth = join(source, "auth.json");
    if (await lstat(auth).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    })) await symlink(auth, join(home, "auth.json"), "file");
    if (session) {
      const root = join(source, "hyperbot-sessions");
      const store = join(root, session.workspace);
      await mkdir(source, { mode: 0o700, recursive: true });
      for (const path of [root, store]) {
        await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        if (!(await lstat(path)).isDirectory()) throw new Error();
      }
      await symlink(store, join(home, "sessions"), "dir");
    }
    return { ...env, CODEX_HOME: home };
  } catch {
    // Config parse errors can contain credentials. Never fall back to the real home.
    throw new HarnessFailure("local_harness_unavailable");
  }
}
