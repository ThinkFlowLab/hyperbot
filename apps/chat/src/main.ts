import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import { startLocalApp } from "@hyperbot/local-app";
import { createChatApp } from "./server.js";

const keyPath = process.env.HYPERBOT_CHAT_LOCAL_KEY_PATH;
await startLocalApp("Hyperbot Chat", "HYPERBOT_CHAT", 8710, options =>
  createChatApp({ ...options, preselectTools: process.env.HYPERBOT_CHAT_TOOL_PRESET !== "none",
    hasProjectKey: () => !!keyPath && existsSync(keyPath),
    saveProjectKey: keyPath && !process.env.HYPERBOT_CHAT_ACCOUNTS_FILE ? async key => {
      try {
        const response = await fetch("https://backend.composio.dev/api/v3.1/auth_configs?limit=1", {
          headers: { "x-api-key": key }, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        if (response.status === 401 || response.status === 403) return "rejected";
        if (!response.ok || !Array.isArray((await response.json() as { items?: unknown }).items)) return "unavailable";
      } catch { return "unavailable"; }
      const temporary = keyPath + "." + randomUUID();
      try {
        await writeFile(temporary, key, { flag: "wx", mode: 0o600 });
        await rename(temporary, keyPath);
      } finally { await unlink(temporary).catch(() => {}); }
    } : undefined,
  }));
