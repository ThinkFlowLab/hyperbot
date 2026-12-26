import { personalBotInstructions } from "./personal-profile.mjs";

/** Core tools the one-click launcher expects when the profile offers them; all available botTools are enabled by default. */
export const fullLocalTools = [
  "ask_user",
  "save_text_artifact",
  "get_utc_time",
  "web_search",
  "fetch_webpage",
  "generate_pptx",
  "generate_xlsx",
  "generate_docx",
  "sandbox_python_file",
  "computer_shell",
  "schedule_follow_up",
];

export async function openFullLocalBot(client, botId) {
  const bots = await client.listBots();
  if (botId) {
    const bot = bots.find(({ id }) => id === botId);
    if (!bot) throw new Error("The requested Bot is unavailable.");
    return bot;
  }
  if (bots.length === 1) return bots[0];
  if (bots.length > 1) throw new Error("More than one Bot. Set HYPERBOT_BOT_ID to select one.");

  const { botTools, features } = await client.capabilities();
  const enabledTools = botTools ? [...new Set(botTools)] : [];
  if (botTools) {
    return client.createBot("Assistant", personalBotInstructions, {
      enabledTools,
      idempotencyKey: features.includes("bot-creation-idempotency")
        ? "hyperbot-full-local-bootstrap-v1"
        : undefined,
    });
  }
  const bot = await client.createBot("Assistant", personalBotInstructions);
  await enableFullLocalTools(client, bot.id);
  return bot;
}

export async function enableFullLocalTools(client, botId) {
  const { botTools } = await client.capabilities();
  const tools = botTools
    ? [...new Set(botTools)]
    : (await client.listBotTools(botId)).map(({ name }) => name);
  for (const name of tools) await client.setBotTool(botId, name, true);
  return tools;
}
