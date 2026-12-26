import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function userProjectPath(directory: string, userId: string) {
  if (!userId) throw new Error("Missing project owner");
  return join(directory, createHash("sha256").update(userId).digest("hex") + ".key");
}

/** Use the same private directory in the Chat host and the connector gateway. */
export function userProjectKeys(directory: string) {
  return {
    has: (userId: string) => existsSync(userProjectPath(directory, userId)),
    async save(userId: string, key: string): Promise<void | "rejected" | "unavailable"> {
      const file = userProjectPath(directory, userId);
      if (!/^[!-~]{12,512}$/.test(key)) return "rejected";
      try {
        const response = await fetch("https://backend.composio.dev/api/v3.1/auth_configs?limit=1", {
          headers: { "x-api-key": key }, redirect: "error", signal: AbortSignal.timeout(10000),
        });
        if (response.status === 401 || response.status === 403) return "rejected";
        if (!response.ok || !Array.isArray((await response.json()).items)) return "unavailable";
      } catch { return "unavailable"; }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const tmp = file + "." + randomUUID();
      try {
        await writeFile(tmp, key, { flag: "wx", mode: 0o600, flush: true });
        await rename(tmp, file);
      } finally { await unlink(tmp).catch(() => {}); }
    },
  };
}
