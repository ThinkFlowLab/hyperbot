import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { AttachmentTools } from "../../packages/execution/dist/task-materials.js";
import { MemoryArtifactStore } from "../../packages/persistence/dist/artifacts.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { Store } from "../../packages/persistence/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { pdfWithText } from "../support/attachment-reader.mjs";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { rgbPng } from "../support/png.mjs";
import { launchStack, spawnWorker, testDirectory, spawnApi } from "../support/process.mjs";

function toolPage(content) {
  try {
    return JSON.parse(content);
  } catch {
    return { text: content, next_offset: null };
  }
}

test("private follow-ups can read the prior Bot attachment without attaching it again", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Reader", "Read the task's files.");
  const conversation = store.createConversation(bot.id, "local-owner");
  const source = store.enqueue(bot.id, conversation.id, "Save the paper.", randomUUID()).run;
  assert.equal(store.claim().id, source.id);
  const id = randomUUID();
  store.tools.registerArtifact({
    id, runId: source.id, groupId: null, name: "paper.pdf", size: 21_807_038,
    mediaType: "application/octet-stream", published: false, createdAt: new Date().toISOString(),
  });
  store.finish(source.id, "succeeded", "The paper is attached.", null);
  const key = randomUUID();
  const followup = store.enqueue(bot.id, conversation.id, "Summarize it.", key).run;
  assert.deepEqual(store.executionContext(followup.id).inputArtifacts?.map(file => file.id), [id]);
  assert.equal(store.enqueue(bot.id, conversation.id, "Summarize it.", key).created, false);
  const other = store.createConversation(bot.id, "local-owner");
  const unrelated = store.enqueue(bot.id, other.id, "Summarize it.", randomUUID()).run;
  assert.equal(store.executionContext(unrelated.id).inputArtifacts, undefined);
});

test("reader history is bounded to earlier personal uploads in the same conversation", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Reader", "Read documents.");
  const chat = () => store.createConversation(bot.id, "local-owner").id;
  const conversation = chat();
  const upload = () => store.saveUpload({ put() {} }, { userId: "local-owner", appId: null },
    randomUUID(), null, "same-name.pdf", Buffer.from(randomUUID())).file.id;
  const send = (files, replyToMessageId, thread = conversation) =>
    store.enqueue(bot.id, thread, "Follow up", randomUUID(), undefined, { artifactIds: files, replyToMessageId }).run.id;
  const ids = run => store.authorizedConversationUploads(run).map(file => file.id);
  const first = upload();
  const source = send([first]);
  const followup = send([]);
  assert.deepEqual(ids(followup), [first]);
  assert.deepEqual(store.authorizedInputArtifacts(followup), []);
  assert.deepEqual(ids(send([], undefined, chat())), []);
  assert.deepEqual(ids(send([first])), []);
  const recent = Array.from({ length: 8 }, upload);
  for (const id of recent) send([id]);
  assert.deepEqual(ids(followup), [first], "later messages must not alter a pending run's scope");
  assert.deepEqual(ids(send([])), recent.toReversed());
  const quoted = send([], store.messageForRun(conversation, source).id);
  assert.deepEqual(ids(quoted), [first, ...recent.toReversed().slice(0, 7)]);
});

test("restarting restores image reads only with history enabled and in the original chat", async t => {
  const path = join(await testDirectory(t, "hyperbot-history-reader-"), "state.sqlite");
  const files = new MemoryArtifactStore();
  const first = new Store(path);
  const bot = first.createBot("Reader", "Read documents.");
  const conversation = first.createConversation(bot.id, "local-owner");
  const bytes = rgbPng(1, 1, Buffer.from([255, 0, 0]));
  const upload = first.saveUpload(files, { userId: "local-owner", appId: null }, randomUUID(), null, "chart.png", bytes).file;
  first.enqueue(bot.id, conversation.id, "A plot.", randomUUID(), undefined, { artifactIds: [upload.id] });
  first.close();

  for (const disabled of ["context-history", ""]) {
    const store = new Store(path, new FeatureSwitches(disabled));
    try {
      const reader = new AttachmentTools(store, files);
      const read = thread => {
        const run = store.enqueue(bot.id, thread, "Which color?", randomUUID()).run;
        return reader.execute({}, { artifact_id: upload.id }, { runId: run.id, signal: AbortSignal.timeout(2000) });
      };
      await assert.rejects(read(store.createConversation(bot.id, "local-owner").id), /unavailable to this task/);
      if (disabled) await assert.rejects(read(conversation.id), /unavailable to this task/);
      else assert.deepEqual(Buffer.from((await read(conversation.id)).image), Buffer.from(bytes));
    } finally {
      store.close();
    }
  }
});

test("a private follow-up can reopen an earlier PDF on demand after a topic change", { timeout: 45_000 }, async t => {
  const { url, requests } = await startFakeModel(t, (body, response) => {
    const content = body.messages.findLast(message => message.role === "user").content;
    const context = content.startsWith("{") ? JSON.parse(content) : { current_request: content };
    const result = body.messages.findLast(message => message.role === "tool");
    const file = context.conversation_uploads?.[0];
    const read = context.current_request === "Verify the sample." && file && !result;
    const message = read ? { role: "assistant", content: null, tool_calls: [{
      id: randomUUID(), type: "function", function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: file.id }) },
    }] } : { role: "assistant", content: result?.content ?? "Received." };
    modelReply(response, body, message, { id: randomUUID(), model: "reopen-fixture" });
  });
  const { client } = await launchStack(t, { model: { name: "reopen-fixture", url }, database: ":memory:", profile: "personal" });
  const bot = await client.createBot("Reader", "Read the authorized attachment.");
  const chat = await client.createConversation(bot.id);
  const pdf = await client.uploadArtifact("notes.pdf", new Blob([pdfWithText("SAMPLE-3071")]), randomUUID());
  const send = async (input, artifactIds) => {
    const { runs: [run] } = await client.postMessage(chat.id, { input, artifactIds }, randomUUID());
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
    assert.equal(result.state, "succeeded", result.error);
    return result.output;
  };
  await send("Keep this for later.", [pdf.id]);
  await send("Change the subject.");
  assert.equal(JSON.stringify(requests).includes("SAMPLE-3071"), false);
  assert.match(await send("Verify the sample."), /SAMPLE-3071/);
  const beforeRead = requests.at(-2);
  assert(beforeRead.tools.some(tool => tool.function.name === "read_artifact"));
  const context = JSON.parse(beforeRead.messages.findLast(message => message.role === "user").content);
  assert.equal(context.input_artifacts, undefined);
  assert.deepEqual(context.conversation_uploads, [{ id: pdf.id, name: pdf.name, mediaType: pdf.mediaType, size: pdf.size }]);
});

test("the default profile reads authorized documents and reports images to a text-only model", { timeout: 115_000 }, async (t) => {
  const folder = await testDirectory(t, "hyperbot-native-documents-");
  const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
  await promisify(execFile)(python, ["-c", `
from pathlib import Path
from docx import Document
from openpyxl import Workbook
from openpyxl.styles import PatternFill
from pptx import Presentation
from zipfile import ZipFile
import sys
import wave
folder = Path(sys.argv[1])
doc = Document()
doc.add_heading('Native Word heading', level=1)
doc.add_paragraph('🐬' * 1000 + 'WORD-END')
doc.save(folder / 'word.docx')
book = Workbook()
book.active.title = 'Planning'
book.active.append(['Name', 'Amount'])
book.active.append(['Budget', 147])
book.active['B2'].fill = PatternFill('solid', fgColor='FFFF0000')
book.active['C2'].fill = PatternFill('solid', fgColor='FF00FF00')
for title, code in [('East', 'OAK-421'), ('West', 'ELM-922')]:
    sheet = book.create_sheet(title)
    sheet.append(['Route', None, 'Count', '   '])
    sheet.append(['Train', code, 3, 0])
    sheet.append(['Bus', None, 2, False])
book.create_sheet('No headers')['B2'] = 'column-only'
calc = book.create_sheet('Invoices')
calc.append(['Units', 'Rate', 'Due'])
calc.append([4, 17, '=A2*B2-3'])
book.save(folder / 'book.xlsx')
deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = 'Native slide title'
slide.notes_slide.notes_text_frame.text = 'Slide note code PPT-492'
deck.save(folder / 'deck.pptx')
with wave.open(str(folder / 'speech.wav'), 'wb') as audio:
    audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
    audio.writeframes(b'\\0' * 1600)
with ZipFile(folder / 'materials.zip', 'w') as archive:
    archive.writestr('folder/report.txt', 'ZIP-MEMBER-931')
    archive.writestr('folder/graph.JSONLD', '{"@id":"zip-record"}')
    archive.writestr('invalid.jsonl', bytes([255]))
    archive.writestr('paged.txt', '🐬' * 5999 + 'XTAIL')
    archive.writestr('exact.txt', '🐬' * 100000)
    archive.writestr('long.txt', '🐬' * 100000 + 'OMITTED')
    archive.writestr('../outside.txt', 'must never be exposed')
    archive.write(folder / 'deck.pptx', 'folder/deck.pptx')
    archive.write(folder / 'book.xlsx', 'folder/book.xlsx')
`, folder]);
  const tools = [];
  let transcriptionCalls = 0;
  const upstream = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      return res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
    }
    const raw = Buffer.concat(await Array.fromAsync(req));
    if (req.url === "/v1/audio/transcriptions") {
      transcriptionCalls++;
      assert.equal(req.headers.authorization, "Bearer fixture-audio");
      assert.match(req.headers["content-type"], /^multipart\/form-data;/);
      assert.match(raw.toString("utf8"), /whisper-1/);
      assert(raw.includes(Buffer.from("WAVE")));
      if (transcriptionCalls === 1) return res.writeHead(503).end();
      if (transcriptionCalls === 2) await new Promise(resolve => setTimeout(resolve, 26_000));
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ text: "Audio transcription code WAV-137 " + "🐬".repeat(1000) + "ASR-END" }));
    }
    const body = JSON.parse(raw);
    assert(!body.messages.some(({ content }) => Array.isArray(content) && content.some(({ type }) => type === "image_url")));
    const replies = body.messages.filter(({ role }) => role === "tool");
    const request = body.messages.findLast(({ role, content }) => role === "user" && typeof content === "string")?.content ?? "";
    const [, id, member] = /Read ([a-f0-9-]{36})(?: member ([a-zA-Z0-9_./-]+))?/.exec(request) ?? [];
    const available = !!body.tools?.some(({ function: fn }) => fn.name === "read_artifact");
    const options = { model: "attachment-fixture", id: randomUUID() };
    const nextOffset = replies.length ? toolPage(replies.at(-1).content).next_offset
      : member === "exact.txt" || member === "long.txt" ? 99000 : 0;
    if (available && id && nextOffset !== null && nextOffset !== undefined) {
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: id, offset: nextOffset, ...(member === undefined ? {} : { member }) }) } }] }, options);
    }
    tools.push(...replies.map(({ content }) => toolPage(content)));
    return modelReply(res, body, { role: "assistant", content: replies.length ? "Read the attachment." : "No attachment available." }, options);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const token = "hyperbot-native-attachment-owner";
  const workerToken = "hyperbot-native-attachment-worker";
  const modelUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const worker = await spawnWorker(t, workerToken, { name: "attachment-fixture", url: modelUrl }, {
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "0", AUDIO_API_KEY: "fixture-audio", AUDIO_TRANSCRIPTION_MODEL: "whisper-1",
    AUDIO_BASE_URL: modelUrl,
  }, python);
  const reader = new WorkerRuntime(new URL(worker.address), workerToken);
  const archive = await readFile(join(folder, "materials.zip"));
  const scope = randomUUID();
  const signal = AbortSignal.timeout(15_000);
  assert.deepEqual(await reader.readAttachment("zip", archive, 0, signal, "long.txt", scope),
    { text: "🐬".repeat(6000), nextOffset: 6000, truncated: true });
  const legacy = await fetch(new URL("/internal/v1/read-attachment", worker.address), {
    method: "POST", signal, headers: { authorization: `Bearer ${workerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ protocol: 1, runId: scope, format: "zip", data: archive.toString("base64"), offset: 0, member: "long.txt" }),
  });
  assert.equal(legacy.status, 200);
  const legacyPage = await legacy.json();
  assert.equal(Object.hasOwn(legacyPage, "truncated"), false);
  assert.equal(legacyPage.nextOffset, 1000);
  assert.equal(legacyPage.text, "🐬".repeat(1000));
  const resumed = await reader.readAttachment("zip", archive, legacyPage.nextOffset, signal, "long.txt", scope);
  assert.equal(resumed.nextOffset, 7000);
  assert.equal((await reader.readAttachment("zip", archive, 99000, signal, "long.txt", scope)).truncated, true);
  const largePdf = pdfWithText("PDF-LARGE-941", 9 * 1024 * 1024);
  assert.deepEqual(await reader.readAttachment("pdf", largePdf, 0, AbortSignal.timeout(10_000)),
    { text: "PDF-LARGE-941", nextOffset: null });
  const server = await spawnApi(t, worker, { api: token, worker: workerToken }, join(folder, "state.sqlite"), { HYPERBOT_PROFILE: "personal" });
  const client = new HyperbotClient(server.address, token);
  const bot = await client.createBot("Reader", "Read the authorized attachment.", { enabledTools: [] });
  const pdf = await client.uploadArtifact("source.PDF", new Blob([pdfWithText("PDF-NATIVE-407")]), randomUUID());
  const docx = await client.uploadArtifact("word.docx", new Blob([await readFile(join(folder, "word.docx"))]), randomUUID());
  const xlsx = await client.uploadArtifact("book.xlsx", new Blob([await readFile(join(folder, "book.xlsx"))]), randomUUID());
  const invalid = await client.uploadArtifact("invalid.xlsx", new Blob(["not a workbook"]), randomUUID());
  const deck = await client.uploadArtifact("deck.pptx", new Blob([await readFile(join(folder, "deck.pptx"))]), randomUUID());
  const zip = await client.uploadArtifact("materials.zip", new Blob([archive]), randomUUID());
  const read = async (file, artifactIds = [file.id], member) => {
    const run = await client.createRun(bot.id, `Read ${file.id}${member ? ` member ${member}` : ""}`, randomUUID(), { artifactIds });
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(file.name.endsWith(".wav") ? 50_000 : 13_000));
    assert.equal(result.state, "succeeded", `${server.diagnostics()}\n${worker.diagnostics()}`);
    return result.output;
  };
  assert.equal(await read(pdf, []), "No attachment available.");
  assert.deepEqual(tools, []);
  await read(pdf, [docx.id]);
  assert.equal(tools.shift().error, "artifact_out_of_scope");
  const graph = JSON.stringify({ "@context": "https://example.invalid/terms", label: "湖".repeat(2600), last: "end" });
  const data = new Blob([graph]);
  const linked = await client.uploadArtifact("graph.jsonld", data, "graph-once");
  assert.equal(linked.mediaType, "text/plain");
  assert.deepEqual(await client.uploadArtifact("graph.jsonld", data, "graph-once"), linked);
  await read(linked, [pdf.id]);
  assert.equal(tools.shift().error, "artifact_out_of_scope");
  await read(linked);
  assert.deepEqual(tools.splice(0), [{ text: graph, next_offset: null }]);
  await read(pdf);
  assert.deepEqual(tools.splice(0), [{ text: "PDF-NATIVE-407", next_offset: null }]);
  await read(docx);
  assert.equal(tools.length, 1);
  const first = tools.shift();
  assert.equal(first.next_offset, null);
  assert.match(first.text, /Native Word heading/);
  assert.match(first.text, /WORD-END$/);
  assert([...first.text].length > 1000);
  await read(xlsx);
  const [workbook] = tools.splice(0);
  assert.match(workbook.text, /Sheet: Planning\nName: Budget, Amount: 147/);
  for (const [sheet, code] of [["East", "OAK-421"], ["West", "ELM-922"]]) {
    assert.ok(workbook.text.includes(
      `Sheet: ${sheet}\nRoute: Train, Count: 3, B2: ${code}, D2: 0\nRoute: Bus, Count: 2, D3: False`), workbook.text);
    assert.equal(workbook.text.split(code).length, 2);
  }
  assert.match(workbook.text, /Column name: Column 2\. Values: column-only/);
  assert.equal(workbook.text.split("column-only").length, 2);
  assert.match(workbook.text, /Solid cell fills in sheet 'Planning':\n#FF0000: B2\n#00FF00: C2$/);
  assert.ok(workbook.text.includes("Formulas in sheet 'Invoices'"));
  assert.ok(workbook.text.includes("C2: =A2*B2-3"));
  assert.equal(workbook.next_offset, null);
  await read(deck);
  assert.match(tools.shift().text, /Native slide title[\s\S]*Slide note code PPT-492/);
  await read(zip);
  const listing = tools.shift();
  assert.equal(listing.archive_index, true);
  assert.match(listing.next, /member paths/);
  const index = listing.text;
  assert.match(index, /folder\/report\.txt/);
  assert.doesNotMatch(index, /outside/);
  await read(zip, [zip.id], "folder/report.txt");
  assert.equal(tools.shift().text, "ZIP-MEMBER-931");
  await read(zip, [zip.id], "folder/graph.JSONLD");
  assert.deepEqual(tools.shift(), { text: '{"@id":"zip-record"}', next_offset: null });
  await read(zip, [zip.id], "invalid.jsonl");
  assert.match(tools.shift().text, /not valid UTF-8 text/);
  await read(zip, [zip.id], "paged.txt");
  assert.deepEqual(tools.splice(0), [
    { text: "🐬".repeat(5999) + "X", next_offset: 6000 }, { text: "TAIL", next_offset: null },
  ]);
  await read(zip, [zip.id], "exact.txt");
  assert.deepEqual(tools.shift(), { text: "🐬".repeat(1000), next_offset: null });
  await read(zip, [zip.id], "long.txt");
  const last = tools.shift();
  assert.equal(last.truncated, true);
  assert.equal(last.next_offset, null);
  assert.equal(last.text, "🐬".repeat(1000));
  await read(zip, [zip.id], "folder/deck.pptx");
  assert.match(tools.shift().text, /PPT-492/);
  await read(zip, [zip.id], "folder/book.xlsx");
  assert.deepEqual(tools.shift(), workbook);
  await read(zip, [zip.id], "../outside.txt");
  assert.equal(tools.shift().text, "The selected ZIP member is unavailable.");
  const audio = await client.uploadArtifact("speech.wav", new Blob([await readFile(join(folder, "speech.wav"))]), randomUUID());
  await read(audio);
  assert.equal(tools.length, 1);
  const transcript = tools.shift();
  assert.match(transcript.text, /^Audio transcription code WAV-137/);
  assert.match(transcript.text, /ASR-END$/);
  assert.equal(transcript.next_offset, null);
  assert.equal(transcriptionCalls, 2);
  await read(audio);
  assert.equal(transcriptionCalls, 3, "A separate run has a separate cache scope");
  tools.splice(0);
  await read(invalid);
  assert.match(tools.shift().text, /Unable to extract text/);
  const png = await client.uploadArtifact("sample.png", new Blob([rgbPng(1, 1, Buffer.from([255, 0, 0]))]), randomUUID());
  await read(png);
  assert.match(tools.shift().text, /select a model that supports images/);
});

test("the isolated slide reader runs without starting the agent harness", async t => {
  const folder = await testDirectory(t, "slide-parser-");
  const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
  const { stdout } = await promisify(execFile)(python, ["-I", "-c", `
import asyncio, io, os, runpy, sys
from pptx import Presentation
from zipfile import ZipFile
reader = runpy.run_path("packages/agent-core/worker/attachment_parser.py")
os.chdir(sys.argv[1])
# Loading the agent harness can exhaust the isolated reader's CPU budget.
sys.modules["openjiuwen.harness"] = None
deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = "Standalone slide"
slide.notes_slide.notes_text_frame.text = "Notes retained"
buf = io.BytesIO()
deck.save(buf)
print(asyncio.run(reader["read_document"]("pptx", buf.getvalue())))
archive = io.BytesIO()
with ZipFile(archive, "w") as z:
    z.writestr("slides.pptx", buf.getvalue())
print(asyncio.run(reader["read_zip"](archive.getvalue(), "slides.pptx")))
`, folder]);
  assert.equal(stdout.split("Standalone slide").length, 3);
  assert.equal(stdout.split("Notes retained").length, 3);
});

test("short PDFs retain page order and the page limit without loading retrieval", async t => {
  const folder = await testDirectory(t, "pdf-parser-");
  const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
  const { stdout } = await promisify(execFile)(python, ["-I", "-c", `
import asyncio, base64, io, os, runpy, sys
from pypdfium2 import PdfDocument
from zipfile import ZipFile
reader = runpy.run_path("packages/agent-core/worker/attachment_parser.py")
os.chdir(sys.argv[1])
sys.modules["openjiuwen.core.retrieval"] = None
buf = io.BytesIO()
with PdfDocument.new() as doc:
    for source in sys.argv[2:]:
        with PdfDocument(base64.b64decode(source)) as page:
            doc.import_pages(page)
    doc.save(buf)
    for _ in range(199):
        doc.new_page(100, 100).close()
    oversized = io.BytesIO()
    doc.save(oversized)
print(asyncio.run(reader["read_document"]("pdf", buf.getvalue())))
archive = io.BytesIO()
with ZipFile(archive, "w") as z:
    z.writestr("source.pdf", buf.getvalue())
print(asyncio.run(reader["read_zip"](archive.getvalue(), "source.pdf")))
try:
    asyncio.run(reader["read_document"]("pdf", oversized.getvalue()))
except ValueError as exc:
    assert "page limit" in str(exc)
else:
    raise AssertionError("Expected the reader to reject 201 pages")
`, folder, pdfWithText("First page").toString("base64"), pdfWithText("Last page").toString("base64")]);
  assert.equal(stdout.split("First page\nLast page").length, 3);
});
