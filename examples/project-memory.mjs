import { createHash } from "node:crypto";

// Resolve the project from the authenticated application session first.
// Only pass immutable IDs that the caller has permission to access.
export async function projectBot(client, projectId) {
  if (typeof projectId !== "string" || !projectId.trim() || !projectId.isWellFormed()) {
    throw new TypeError("Expected a stable project ID");
  }
  const digest = createHash("sha256").update(projectId).digest("hex");
  const bot = await client.createBot(`Project ${digest.slice(0, 12)}`,
    "Help the owner with this project. Use relevant project notes.", {
      idempotencyKey: `project-memory-v1-${digest}`,
    });
  if ((await client.listBotShares(bot.id)).length) {
    throw new Error("Project Bot has active shares");
  }
  return bot;
}
