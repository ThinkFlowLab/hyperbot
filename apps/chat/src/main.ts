import { startLocalApp } from "@hyperbot/local-app";
import { createChatApp } from "./server.js";

await startLocalApp("Hyperbot Chat", "HYPERBOT_CHAT", 8710, options =>
  createChatApp({ ...options, preselectTools: process.env.HYPERBOT_CHAT_TOOL_PRESET === "full-local" }));
