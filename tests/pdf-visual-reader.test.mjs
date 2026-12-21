import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { pdfWithText } from "./support/attachment-reader.mjs";
import { startFakeModel, modelReply } from "./support/openai.mjs";
import { rgbPng } from "./support/png.mjs";
import { spawnWorker, testDirectory, spawnApi } from "./support/process.mjs";

function toolPage(content) {
  try {
    return JSON.parse(content);
  } catch {
    return { text: content, next_offset: null };
  }
}

test("the default profile reads authorized text and visual PDF content and allows more than twelve tool rounds", { timeout: 90_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-native-documents-");
  const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
  await promisify(execFile)(python, ["-c", `
from pathlib import Path
from docx import Document
from openpyxl import Workbook
from PIL import Image
import sys
folder = Path(sys.argv[1])
doc = Document()
doc.add_heading('Native Word heading', level=1)
doc.add_paragraph('🐬' * 1000 + 'WORD-END')
doc.save(folder / 'word.docx')
book = Workbook()
book.active.title = 'Planning'
book.active.append(['Name', 'Amount'])
book.active.append(['Budget', 147])
book.save(folder / 'book.xlsx')
Image.new('RGB', (100, 100), 'red').save(folder / 'scan.pdf')
`, folder]);
  const tools = [];
  let previews = 0;
  const upstream = await startFakeModel(t, (body, res, req) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "text-only" }] }));
      return;
    }
    if (body.messages.some(({ content }) => Array.isArray(content) && content.some(({ image_url }) =>
      image_url?.url?.startsWith("data:image/jpeg;base64,")))) {
      assert.equal(body.model, "attachment-fixture");
      previews++;
    }
    const replies = body.messages.filter(({ role }) => role === "tool");
    const request = body.messages.findLast(({ role, content }) => role === "user" && typeof content === "string")?.content ?? "";
    const id = /(?:Read|Probe) ([a-f0-9-]{36})/.exec(request)?.[1];
    const available = !!body.tools?.some(({ function: fn }) => fn.name === "read_artifact");
    const options = { model: body.model, id: randomUUID() };
    const probe = request.includes("Probe ");
    const nextOffset = probe ? (replies.length < 13 ? replies.length : null)
      : (replies.length ? toolPage(replies.at(-1).content).next_offset : 0);
    if (available && id && nextOffset !== null && nextOffset !== undefined) {
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: id, offset: nextOffset }) } }] }, options);
    }
    tools.push(...replies.map(({ content }) => toolPage(content)));
    return modelReply(res, body, { role: "assistant", content: replies.length ? "Read the attachment." : "No attachment available." }, options);
  });
  const token = "hyperbot-native-attachment-owner";
  const workerToken = "hyperbot-native-attachment-worker";
  const worker = await spawnWorker(t, workerToken, { name: "attachment-fixture", url: upstream.url }, { HYPERBOT_MODEL_ACCEPTS_IMAGES: "1" }, python);
  const server = await spawnApi(t, worker, { api: token, worker: workerToken }, join(folder, "state.sqlite"), { HYPERBOT_PROFILE: "personal" });
  const client = new HyperbotClient(server.address, token);
  const bot = await client.createBot("Reader", "Read the authorized attachment.");
  const textOnly = await client.createBot("Text reader", "Read the authorized attachment.");
  await client.updateBot(textOnly.id, { modelId: "text-only" });
  const pdf = await client.uploadArtifact("source.PDF", new Blob([pdfWithText("PDF-NATIVE-407")]), randomUUID());
  const docx = await client.uploadArtifact("word.docx", new Blob([await readFile(join(folder, "word.docx"))]), randomUUID());
  const xlsx = await client.uploadArtifact("book.xlsx", new Blob([await readFile(join(folder, "book.xlsx"))]), randomUUID());
  const invalid = await client.uploadArtifact("invalid.xlsx", new Blob(["not a workbook"]), randomUUID());
  const read = async (file, artifactIds = [file.id], reader = bot, verb = "Read") => {
    const run = await client.createRun(reader.id, `${verb} ${file.id}`, randomUUID(), { artifactIds });
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(verb === "Probe" ? 35_000 : 20_000));
    assert.equal(result.state, "succeeded", `${server.diagnostics()}\n${worker.diagnostics()}`);
    return result.output;
  };
  assert.equal(await read(pdf, []), "No attachment available.");
  assert.deepEqual(tools, []);
  await read(pdf, [docx.id]);
  const [unauthorized] = tools.splice(0);
  assert.equal(unauthorized.error, "artifact_out_of_scope");
  assert.match(unauthorized.next, /attach it again with Reference/);
  await read(pdf);
  assert.deepEqual(tools.splice(0), [{ text: "PDF-NATIVE-407", next_offset: null }]);
  const body = "signal".repeat(400) + "FINAL-MARK";
  const bytes = pdfWithText(body);
  const report = await client.uploadArtifact("report.PDF", new Blob([bytes]), randomUUID());
  await read(report);
  assert.deepEqual(tools.splice(0), [{ text: body, next_offset: null }]);
  // The cache belongs to the run. The page size belongs to the requesting host.
  const runId = randomUUID();
  async function page(offset, enabled) {
    const response = await fetch(new URL("/internal/v1/read-attachment", worker.address), {
      method: "POST", signal: AbortSignal.timeout(18_000),
      headers: { authorization: `Bearer ${workerToken}`, "content-type": "application/json",
        ...(enabled && { "x-hyperbot-complete-pdf": "1" }) },
      body: JSON.stringify({ protocol: 1, runId, format: "pdf", data: bytes.toString("base64"), offset }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const old = await page(0, false);
  assert.equal(old.nextOffset, 1000);
  assert.equal((await page(0, true)).text, body);
  assert.deepEqual(await page(0, false), old);
  const middle = await page(old.nextOffset, true);
  assert.equal(middle.nextOffset, 2000);
  const end = await page(middle.nextOffset, true);
  assert.equal(end.nextOffset, null);
  assert.equal(old.text + middle.text + end.text, body);
  await read(docx);
  const [first, second] = tools.splice(0);
  assert.equal(first.next_offset, 1000);
  assert.match(first.text, /Native Word heading/);
  assert.equal(second.next_offset, null);
  assert.match(second.text, /WORD-END$/);
  assert.equal([...first.text].length, 1000);
  await read(xlsx);
  assert.deepEqual(tools.splice(0), [{ text: "Sheet: Planning\nName: Budget, Amount: 147", next_offset: null }]);
  await read(invalid);
  assert.match(tools.shift().text, /Unable to extract text/);
  const png = await client.uploadArtifact("sample.png", new Blob([rgbPng(1, 1, Buffer.from([255, 0, 0]))]), randomUUID());
  await read(png, [png.id], textOnly);
  assert.match(tools.shift().text, /select a model that supports images/);
  const scan = await client.uploadArtifact("scan.pdf", new Blob([await readFile(join(folder, "scan.pdf"))]), randomUUID());
  await read(scan, [scan.id], textOnly);
  assert.match(tools.shift().preview, /cannot see the PDF page preview/);
  assert.equal(previews, 0);
  await read(scan);
  assert.match(tools.shift().preview, /first PDF page is provided as an image/);
  assert.equal(previews, 1);
  await read(pdf, [pdf.id], bot, "Probe");
  assert.equal(tools.length, 13);
});
