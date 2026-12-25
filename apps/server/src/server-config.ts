import { join } from "node:path";

/** Loopback by default; containers set HYPERBOT_HOST=0.0.0.0. The Worker and agent channel stay on 127.0.0.1. */
export function apiBindHost(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.HYPERBOT_HOST?.trim() || "127.0.0.1";
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!/^[A-Za-z0-9._:-]+$/.test(bare)) throw new Error("HYPERBOT_HOST must be a host name or IP address");
  return bare;
}

/** HYPERBOT_DB wins; otherwise HYPERBOT_DATA_DIR holds the database, artifacts and github.key together. */
export function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HYPERBOT_DB) return env.HYPERBOT_DB;
  const root = env.HYPERBOT_DATA_DIR?.trim();
  if (!root) return "data/hyperbot.sqlite";
  const trimmed = root.replace(/\/+$/, "");
  return join(trimmed || "/", "hyperbot.sqlite");
}
