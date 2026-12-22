import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import { startLocalApp } from "@hyperbot/local-app";
import { createChatApp } from "./server.js";

const keyPath = process.env.HYPERBOT_CHAT_LOCAL_KEY_PATH;
await startLocalApp("Hyperbot Chat", "HYPERBOT_CHAT", 8710, options =>
  createChatApp({ ...options, preselectTools: process.env.HYPERBOT_CHAT_TOOL_PRESET === "full-local",
    saveProjectKey: keyPath && !process.env.HYPERBOT_CHAT_ACCOUNTS_FILE ? async key => {
      const temporary = keyPath + "." + randomUUID();
      try {
        await writeFile(temporary, key, { flag: "wx", mode: 0o600 });
        await rename(temporary, keyPath);
      } finally { await unlink(temporary).catch(() => {}); }
    } : undefined,
  }));
