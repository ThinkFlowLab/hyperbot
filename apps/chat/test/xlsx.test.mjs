import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";
import { launchStack } from "../../../tests/support/process.mjs";
import { startFakeModel, modelReply } from "../../../tests/support/openai.mjs";
import { createChatApp } from "../dist/server.js";

test("full-local Excel skill delivers an approved workbook through Chat without shell tools", { timeout: 60000 }, async t => {
  const credential = randomUUID(), accessKey = randomUUID();
  const workbook = { filename: "销售.xlsx", sheets: [
    { name: "核对", rows: [["J11-XLSX-OK"]] },
    { name: "明细", header: true, rows: [["地区", "金额"], ["上海", 42.5]] },
  ] };
  const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
    id: name, type: "function", function: { name, arguments: JSON.stringify(args) },
  }] });
  const seen = [];
  const model = await startFakeModel(t, (body, response) => {
    const last = body.messages.at(-1);
    seen.push(last);
    const message = last.role === "user" ? call("read_skill", { name: "xlsx" })
      : last.tool_call_id === "read_skill" ? call("generate_xlsx", workbook)
      : last.tool_call_id === "generate_xlsx" ? call("read_artifact", { artifact_id: /Artifact ID: ([a-f0-9-]+)/.exec(last.content)?.[1] })
      : { role: "assistant", content: "Workbook attached." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const { client, server } = await launchStack(t, {
    database: ":memory:", profile: "examples/full-local.profile.json", tokens: { api: credential },
    model: { name: "fixture", url: model.url }, env: { server: { HYPERBOT_DOCKER_COMMAND: "missing-docker" } },
  });
  const bot = await client.createBot("Analyst", "Create Excel workbooks.", { enabledTools: ["generate_xlsx"] });
  const conversation = await client.createConversation(bot.id);
  const chat = createChatApp({ baseUrl: server.address, credential, accessKey });
  t.after(() => chat.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const url = await chat.listen({ port: 0, host: "127.0.0.1" });
  await page.goto(url + "/#bot/" + bot.id + "/" + conversation.id);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("用 xlsx 技能生成销售表");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const approve = page.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" });
  await approve.waitFor();
  assert.match(seen.at(-1).content, /Rows start at A1/);
  const [action] = await client.listActions();
  assert.equal(action.toolName, "generate_xlsx");
  assert.deepEqual(action.parameters, workbook);
  assert.deepEqual(await client.listArtifacts(action.runId), []);
  await approve.click();
  await page.getByText("Workbook attached.", { exact: true }).waitFor();
  assert.match(seen.at(-2).content, /Artifact ID:/);
  assert.equal(seen.at(-1).tool_call_id, "read_artifact");
  assert.match(seen.at(-1).content, /J11-XLSX-OK/);
  assert.match(seen.at(-1).content, /上海/);
  assert.match(seen.at(-1).content, /42\.5/);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: /销售.xlsx/ }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), workbook.filename);
  const [artifact] = await client.listArtifacts(action.runId);
  assert.deepEqual(await readFile(await file.path()), Buffer.from(await (await client.downloadArtifact(artifact.id)).arrayBuffer()));
});
