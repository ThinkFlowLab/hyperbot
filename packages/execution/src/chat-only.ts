import { parse, type ParseError } from "jsonc-parser";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HarnessFailure } from "./harness-types.js";

// Chat-only profiles must not import user MCP servers either. Preserve
// model selection without handing OpenCode its global plugin/MCP config.
export function chatOnly(id: string, env: NodeJS.ProcessEnv, cwd: string, args: string[]) {
  const home = env.HOME || homedir();
  function settings(file: string) {
    const path = join(home, file);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
    const errors: ParseError[] = [];
    const value = parse(readFileSync(path, "utf8"), errors, { allowTrailingComma: true });
    if (errors.length || !value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  }
  try {
    if (id === "opencode") {
      env.XDG_CONFIG_HOME = cwd;
      const config = Object.assign(Object.create(null), ...["config.json", "opencode.json", "opencode.jsonc"]
        .map(file => settings(".config/opencode/" + file)));
      const { provider, model, small_model, enabled_providers, disabled_providers } = config;
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ provider, model, small_model, enabled_providers, disabled_providers,
        permission: { "*": "deny" }, autoupdate: false });
    }
    if (id === "copilot") {
      const plugins = join(home, ".copilot/installed-plugins");
      if (statSync(plugins, { throwIfNoEntry: false }) && readdirSync(plugins).length) throw new Error();
      for (const name of Object.keys(settings(".copilot/mcp-config.json").mcpServers ?? {})) {
        if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(name)) throw new Error();
        args.unshift("--disable-mcp-server", name);
      }
    }
    // Cursor has no strict MCP allowlist. Refuse an ambiguous launch.
    if (id === "cursor" && Object.keys(settings(".cursor/mcp.json").mcpServers ?? {}).length) throw new Error();
  } catch { throw new HarnessFailure("local_harness_unavailable"); }
}
