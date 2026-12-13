import { quoteRequest } from "./quote-routing.mjs";

// Routes and source IDs come from the authenticated application, never from model output.
export async function reviewQuotes(client, routes, prices, runId, signal) {
  const expected = quoteRequest(routes, prices);
  const { reviewer } = routes;
  if (!reviewer || reviewer === expected.botId) throw new Error("Use a separate reviewer");
  const minimum = String(Math.min(...prices));
  const question = `Independently find the lowest price in cents among [${prices.join(", ")}]. Reply with digits only.`;
  const author = await client.getRun(runId);
  if (author.id !== runId || author.botId !== expected.botId || author.state !== "succeeded"
    || author.input !== expected.input || author.conversationId || author.groupId || author.parentRunId || author.triggerSource) {
    throw new Error("Expected the completed standalone quote run");
  }
  for (const id of [author.botId, reviewer]) {
    const bot = await client.getBot(id);
    if (bot.shared || (await client.listBotShares(id)).length) throw new Error("Use private quote Bots");
  }
  signal.throwIfAborted();
  const check = await client.createRun(reviewer, question, "independent-quote-" + author.id);
  const review = await client.waitForRun(check.id, undefined, signal);
  if (review.botId !== reviewer || review.input !== question || review.state !== "succeeded") {
    throw new Error("Review incomplete");
  }
  const accepted = author.output === minimum && review.output === minimum;
  return { authorId: author.id, reviewId: review.id, accepted, cents: accepted ? Number(minimum) : null };
}
