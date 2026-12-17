import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient, HyperbotHttpError } from "@hyperbot/sdk";

const { HYPERBOT_API_URL: url, HYPERBOT_APP_TOKEN: token } = process.env;
if (!url || !token) throw new Error("Set HYPERBOT_API_URL and HYPERBOT_APP_TOKEN for a human with the bots scope.");
const [key = randomUUID(), decision, actionId, extra] = process.argv.slice(2);
if (!/^[a-f0-9-]{36}$/.test(key) || extra !== undefined ||
    (decision !== undefined && (!["approve", "deny"].includes(decision) || !actionId))) {
  throw new Error("Usage: node reviewed-file.mjs [request-key [approve|deny action-id]]");
}
const resume = `node reviewed-file.mjs ${key}`;
console.log("Resume with", resume);
const client = new HyperbotClient(url, token);
const tool = "save_text_artifact";
const name = "handover.md";
const text = "# Handover\nReady for review.";

async function follow() {
  const bot = await client.createBot("Handover", "Use the requested file tool once. Respect refusal.", {
    enabledTools: [tool], idempotencyKey: key,
  });
  const task = await client.createRun(bot.id,
    `Call ${tool} once with these exact parameters: ${JSON.stringify({ name, format: "markdown", text })}`, key);
  console.log("Run", task.id);
  const signal = AbortSignal.timeout(90_000);
  let decided = false;
  let run;
  while (true) {
    run = await client.getRun(task.id, signal);
    if (run.state === "succeeded") break;
    if (run.state === "waiting_user") {
      const actions = (await client.listActions(run.id, signal)).filter(item => item.status === "pending");
      const [action] = actions;
      if (actions.length !== 1 || action.kind !== "approval" || action.toolName !== tool ||
          action.runId !== run.id || Object.keys(action.parameters).length !== 3 ||
          action.parameters.name !== name || action.parameters.text !== text ||
          action.parameters.format !== "markdown") throw new Error("Unexpected request. Review the run in Chat.");
      if (!decision || action.id !== actionId || decided) {
        console.log("Requested write", JSON.stringify(action.parameters));
        console.log(`Approve with ${resume} approve ${action.id}`);
        console.log(`Decline with ${resume} deny ${action.id}`);
        return;
      }
      await client.resolveAction(action.id, { decision }, signal);
      if (decision === "deny") return console.log("Declined. No download requested.");
      decided = true;
    } else if (!["queued", "running"].includes(run.state)) {
      throw new Error(`Check the run before continuing (${run.error ?? run.state}).`);
    }
    await sleep(250, undefined, { signal });
  }
  if (decision && !decided) throw new Error("No matching pending action. Resume without a decision to retrieve the result.");
  const files = await client.listArtifacts(task.id);
  if (!files.length) {
    // A lost decision response leaves no pending action. Check the original attempt.
    const writes = new Map();
    for await (const event of client.executionEvents(task.id, 0, signal)) {
      if (event.type === "tool.state_changed" && event.name === tool && event.attempt === (run.attempt ?? 0)) {
        writes.set(event.callId, event.status);
      }
    }
    if (writes.size === 1 && [...writes.values()][0] === "denied") {
      return console.log("The write was denied. No file to download.");
    }
  }
  if (files.length !== 1 || files[0].name !== name) throw new Error("Expected one approved handover file.");
  const bytes = Buffer.from(await (await client.downloadArtifact(files[0].id)).arrayBuffer());
  if (!bytes.equals(Buffer.from(text))) throw new Error("Download differs from the requested file.");
  await writeFile(name, bytes, { flag: "wx", mode: 0o600 });
  console.log("Verified download", name);
}

try {
  await follow();
} catch (error) {
  if (error instanceof HyperbotHttpError && [401, 403].includes(error.status)) {
    console.error("Check the original human credential and bots scope. Resume with the same request key.");
  } else if (error.name === "TimeoutError" || error.name === "AbortError" || error.message === "fetch failed") {
    console.error("Response interrupted. Reconnect to the same server and resume without a decision.");
  } else {
    throw error;
  }
  process.exitCode = 1;
}
