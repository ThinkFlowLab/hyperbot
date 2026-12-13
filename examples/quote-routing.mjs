// The application owns both Bot IDs and approves which models may see this data.
export function quoteRequest(routes, quotes) {
  if (!Array.isArray(quotes) || !quotes.length || quotes.length > 20
    || !Array.from(quotes).every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new TypeError("Expected one to twenty positive integer quotes in cents");
  }
  const compare = quotes.length > 1;
  const botId = compare ? routes.comparison : routes.single;
  const modelId = compare ? "deepseek-pro" : "deepseek-flash";
  if (!botId || routes.comparison === routes.single) throw new Error("Configure distinct quote Bots");
  const input = compare
    ? `Compare these quotes in cents: ${quotes.join(", ")}. Return only the smallest amount.`
    : `The quoted price is ${quotes[0]} cents. Return only the amount.`;
  return { botId, modelId, input };
}

export async function submitQuotes(client, routes, quotes, key) {
  const { botId, modelId, input } = quoteRequest(routes, quotes);
  const [bot, catalog] = await Promise.all([client.getBot(botId), client.listModels()]);
  if (bot.id !== botId || bot.shared || bot.modelId !== modelId || !catalog.models.some(model => model.id === modelId)) {
    throw new Error("Quote route unavailable");
  }
  return client.createRun(botId, input, key);
}
