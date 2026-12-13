import { randomUUID } from "node:crypto";
import { HyperbotClient } from "@hyperbot/sdk";

const { HYPERBOT_API_URL, HYPERBOT_APP_TOKEN } = process.env;
if (!HYPERBOT_API_URL || !HYPERBOT_APP_TOKEN) throw new Error("Set the API URL and application credential");
const client = new HyperbotClient(HYPERBOT_API_URL, HYPERBOT_APP_TOKEN);
const tool = "lookup_return_window";
if (!(await client.capabilities()).botTools?.includes(tool)) throw new Error("Load the returns profile first");
const bot = await client.createBot("Returns", "Answer return policy questions.", { enabledTools: [tool] });
const run = await client.createRun(bot.id, "What is the standard return window?", randomUUID());
const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(90_000));
if (done.state !== "succeeded") throw new Error(done.error ?? done.state);
const usage = await client.runUsage(run.id);
if (!usage.tools?.some(row => row.name === tool && row.finished > 0)) throw new Error("Missing policy lookup");
console.log(done.output);
