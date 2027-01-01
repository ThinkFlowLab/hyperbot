import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";
import { launchStack } from "../../../tests/support/process.mjs";
import { startFakeModel, modelReply } from "../../../tests/support/openai.mjs";
import { createChatApp } from "../dist/server.js";

const cases = [
  {
    skill: "xlsx", prompt: "用 xlsx 技能生成销售表", instructions: /Rows start at A1/,
    input: { filename: "销售.xlsx", sheets: [
      { name: "核对", rows: [["J11-XLSX-OK"]] },
      { name: "明细", header: true, rows: [["地区", "金额"], ["上海", 42.5]] },
    ] },
    expected: ["J11-XLSX-OK", "上海", "42.5"],
  },
  {
    skill: "docx", prompt: "用 docx 技能生成周报", instructions: /one bullet block per item/,
    input: { filename: "周报.docx", title: "本周进展", blocks: [
      { type: "heading", text: "工作摘要" }, { type: "paragraph", text: "核对完毕。" },
      { type: "bullet", text: "跟进交付" }, { type: "table", rows: [["地点", "进度"], ["北京", "已完成"]] },
    ] },
    expected: ["# 本周进展", "## 工作摘要", "核对完毕。", "跟进交付", "北京", "已完成"],
  },
];

for (const { skill, prompt, instructions, input, expected } of cases) {
  test(`full-local ${skill} skill delivers an approved attachment through Chat without shell tools`, { timeout: 60000 },
    t => checkDocument(t, skill, prompt, instructions, input, expected));
}

async function checkDocument(t, skill, prompt, instructions, input, expected) {
  const credential = randomUUID(), accessKey = randomUUID();
  const tool = "generate_" + skill;
  const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
    id: name, type: "function", function: { name, arguments: JSON.stringify(args) },
  }] });
  const seen = [];
  const model = await startFakeModel(t, (body, response) => {
    // A progress reminder can follow the receipt. Only a tool result advances this single-turn workflow.
    const last = body.messages.findLast(message => message.role === "tool") ?? body.messages.at(-1);
    seen.push(last);
    const message = last.role === "user" ? call("read_skill", { name: skill })
      : last.tool_call_id === "read_skill" ? call(tool, input)
      : last.tool_call_id === tool ? call("read_artifact", { artifact_id: /Artifact ID: ([a-f0-9-]+)/.exec(last.content)?.[1] })
      : { role: "assistant", content: "File attached." };
    modelReply(response, body, message, { id: randomUUID(), model: "fixture" });
  });
  const { client, server } = await launchStack(t, {
    database: ":memory:", profile: "examples/full-local.profile.json", tokens: { api: credential },
    model: { name: "fixture", url: model.url }, env: { server: { HYPERBOT_DOCKER_COMMAND: "missing-docker" } },
  });
  const bot = await client.createBot("Analyst", "Create documents.", { enabledTools: [tool] });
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
  await page.getByRole("textbox", { name: "Message" }).fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const approve = page.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" });
  await approve.waitFor();
  assert.match(seen.at(-1).content, instructions);
  const [action] = await client.listActions();
  assert.equal(action.toolName, tool);
  assert.deepEqual(action.parameters, input);
  assert.deepEqual(await client.listArtifacts(action.runId), []);
  await approve.click();
  await page.getByText("File attached.", { exact: true }).waitFor();
  assert.match(seen.at(-2).content, /Artifact ID:/);
  assert.deepEqual(seen.map(message => message.tool_call_id), [undefined, "read_skill", tool, "read_artifact"]);
  for (const value of expected) assert.ok(seen.at(-1).content.includes(value), seen.at(-1).content);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: input.filename }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), input.filename);
  const [artifact] = await client.listArtifacts(action.runId);
  assert.deepEqual(await readFile(await file.path()), Buffer.from(await (await client.downloadArtifact(artifact.id)).arrayBuffer()));
}
