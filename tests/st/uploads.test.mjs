import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { writeProfile } from "../support/profiles.mjs";
import { maxUploadBytes } from "../../packages/contracts/dist/index.js";
import { uploadMediaType } from "../../packages/persistence/dist/artifact-media.js";
import { AttachmentTools } from "../../packages/execution/dist/task-materials.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply, startFakeModel } from "../support/openai.mjs";
import { rgbPng } from "../support/png.mjs";
import { launchStack, stop } from "../support/process.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=";

const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>示例</text></svg>';

test("only well-formed UTF-8 SVG documents qualify for an SVG preview", () => {
  assert.equal(uploadMediaType("plot.SVG", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>' + svg)), "image/svg+xml");
  assert.equal(uploadMediaType("plot.xml", Buffer.from(svg)), "text/plain");
  const atLimit = svg + " ".repeat(1024 * 1024 - Buffer.byteLength(svg));
  assert.equal(uploadMediaType("plot.svg", Buffer.from(atLimit)), "image/svg+xml");
  const nested = svg.replace("<text>示例</text>", "<g>".repeat(128) + "</g>".repeat(128));
  for (const data of [atLimit + " ", nested, "<html>" + svg + "</html>", "<svg/>", svg + svg, svg.slice(0, -6),
    '<!DOCTYPE svg>' + svg, '<?xml-stylesheet href="other.css"?>' + svg,
    '<?xml version="1.0" encoding="iso-8859-1"?>' + svg, Buffer.concat([Buffer.from(svg), Buffer.from([255])])]) {
    assert.equal(uploadMediaType("plot.svg", Buffer.from(data)), "application/octet-stream");
  }
});

test("uploaded text, images and plugin-read files reach Agent Core with attachment authorization", { timeout: 45_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-attachment-reader-"));
  const extension = join(folder, "attachment-reader.mjs");
  const reads = join(folder, "reads.log");
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(extension, `
    import { appendFile } from "node:fs/promises";
    const reader = { id: "attachment-text-reader" };
    const provider = {
      id: "sample-document", version: "1", supports: ({ name }) => name.endsWith(".sample"),
      async read(file, bytes, offset, signal) {
        signal.throwIfAborted();
        const words = new TextDecoder().decode(bytes).split("|");
        await appendFile(${JSON.stringify(reads)}, file.id + ":" + offset + "\\n");
        return { text: words[offset ? 1 : 0], nextOffset: offset ? null : words[0].length };
      },
    };
    export default { apiVersion: 1, id: "fixture-reader", version: "1", plugins: [{
      id: "fixture-attachment-reader", version: "1", provides: [reader], activate(host) { host.provide(reader, provider); },
    }] };
  `);
  let image, note, file, detached;
  const { url, requests } = await startFakeModel(t, (body, response) => {
    const sent = new Set(body.messages.flatMap(({ tool_calls = [] }) => tool_calls.map(({ id }) => id)));
    const next = [["read-image", image.id], ["read-note", note.id], ["read-file", file.id], ["read-next", file.id, 13],
      ["read-detached", detached.id]].find(([id]) => !sent.has(id));
    const message = next ? { role: "assistant", content: null, tool_calls: [{
      id: next[0], type: "function", function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: next[1], offset: next[2] }) },
    }] } : { role: "assistant", content: "Read authorized files." };
    modelReply(response, body, message, { id: randomUUID(), model: "upload-fixture" });
  });
  const { client: admin, worker, server: { address: base } } = await launchStack(t, {
    model: { name: "upload-fixture", url }, database: ":memory:", profile: await writeProfile(folder, [extension]),
    tokens: { api: "hyperbot-upload-owner-fixture", worker: "hyperbot-upload-worker-fixture" },
    env: { worker: { HYPERBOT_MODEL_ACCEPTS_IMAGES: "1" } },
  });
  const bot = await admin.createBot("Reader", "Read attachments.");
  const conversation = await admin.createConversation(bot.id);
  const photo = new Blob([Buffer.from(png, "base64")]);
  const group = await admin.createGroup("Working group");
  const elsewhere = await admin.createGroup("Other group");
  const guestUser = await admin.createUser("Group guest");
  const registration = await admin.createApplication("Group fixture", ["bots", "groups"]);
  const guest = new HyperbotClient(base, await admin.issueAppCredential(registration.id, guestUser.id));
  await admin.addGroupMember(group.id, "user", guestUser.id);
  assert((await admin.capabilities()).features.includes("artifact-uploads"));

  image = await admin.uploadArtifact("样图.png", photo, "image");
  assert.deepEqual([image.mediaType, image.runId], ["image/png", null]);
  assert.deepEqual(await admin.uploadArtifact("样图.png", photo, "image"), image);
  await assert.rejects(admin.uploadArtifact("changed.png", photo, "image"), { status: 409 });
  await assert.rejects(guest.artifactImage(image.id), { status: 404 });
  assert.deepEqual(Buffer.from(await (await admin.artifactImage(image.id)).arrayBuffer()), Buffer.from(png, "base64"));
  const diagram = await admin.uploadArtifact("plot.svg", new Blob([svg]), "plot");
  assert.equal(diagram.mediaType, "image/svg+xml");
  await assert.rejects(guest.artifactImage(diagram.id), { status: 404 });
  await assert.rejects(admin.previewArtifact(diagram.id), { status: 415 });
  const inline = await admin.artifactImage(diagram.id);
  assert.match(inline.headers.get("content-type"), /^image\/svg\+xml/);
  assert.match(inline.headers.get("content-security-policy"), /^sandbox; default-src 'none'; style-src 'unsafe-inline'/);
  assert.equal(inline.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await inline.text(), svg);
  const original = await admin.downloadArtifact(diagram.id);
  assert.match(original.headers.get("content-disposition"), /^attachment/);
  assert.equal(await original.text(), svg);
  const invalid = await admin.uploadArtifact("invalid.svg", new Blob(["<html/>"]), "invalid");
  await assert.rejects(admin.artifactImage(invalid.id), { status: 415 });
  note = await admin.uploadArtifact("notes.md", new Blob(["Attachment contents for the model."]), "note");
  file = await admin.uploadArtifact("document.sample", new Blob(["Document page|Second page"]), "document");
  detached = await admin.uploadArtifact("detached.sample", new Blob(["Unattached secret|Other data"]), "detached");
  assert.equal(file.mediaType, "application/octet-stream");
  assert.equal((await admin.previewArtifact(note.id)).text, "Attachment contents for the model.");
  const { message, runs: [run] } = await admin.postMessage(conversation.id, {
    input: "Read these files", artifactIds: [image.id, note.id, file.id],
  }, "chat");
  assert.deepEqual(new Set(message.artifacts.map(({ id }) => id)), new Set([image.id, note.id, file.id]));
  const result = await admin.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(result.output, "Read authorized files.", worker.diagnostics());
  assert(requests.some(({ messages }) => messages.some(({ role, content }) => role === "user" && Array.isArray(content)
    && content.some((part) => part.image_url?.url === `data:image/png;base64,${png}`))));
  assert(!JSON.stringify(requests.at(-1).messages).includes(`data:image/png;base64,${png}`));
  assert(JSON.stringify(requests.at(-1).messages).includes("Attachment contents for the model."));
  assert(JSON.stringify(requests.at(-1).messages).includes("Second page"));
  assert(!JSON.stringify(requests.at(-1).messages).includes("Unattached secret"));
  assert.equal(await readFile(reads, "utf8"), `${file.id}:0\n${file.id}:13\n`);

  const upload = await admin.uploadArtifact("group.png", photo, "group-image", group.id);
  await assert.rejects(guest.downloadArtifact(upload.id), { status: 404 });
  await assert.rejects(admin.postGroupMessage(elsewhere.id, { input: "Wrong room", artifactIds: [upload.id] }, "wrong"), { status: 404 });
  await assert.rejects(admin.postGroupMessage(group.id, { input: "Private photo", artifactIds: [image.id] }, "private"), { status: 404 });
  const post = { input: "Shared photo", artifactIds: [upload.id] };
  const sent = await admin.postGroupMessage(group.id, post, "shared");
  assert.equal(sent.message.artifacts[0].id, upload.id);
  assert.equal((await admin.postGroupMessage(group.id, post, "shared")).message.id, sent.message.id);
  assert.deepEqual(Buffer.from(await (await guest.downloadArtifact(upload.id)).arrayBuffer()), Buffer.from(png, "base64"));
  assert((await guest.listGroupArtifacts(group.id)).some(({ id }) => id === upload.id));
  await admin.removeGroupMember(group.id, "user", guestUser.id);
  await assert.rejects(guest.artifactImage(upload.id), { status: 404 });
});


test("a large image tool result survives a cold PersistentAgent restart", { timeout: 40_000 }, async (t) => {
  const side = 1650;
  const image = rgbPng(side, side, randomBytes(side * side * 3));
  const dataUrl = `data:image/png;base64,${image.toString("base64")}`;
  assert(image.length > 7 * 1024 * 1024 && image.length <= maxUploadBytes);
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-image-restart-"));
  const database = join(folder, "state.sqlite");
  t.after(() => rm(folder, { recursive: true, force: true }));
  const requests = [];
  let upload;
  const { url } = await startFakeModel(t, (body, response) => {
    requests.push(body.messages);
    const observed = (id) => body.messages.some((message) => message.role === "tool" && message.tool_call_id === id);
    const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [
      { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] });
    const message = !observed("open-photo") ? call("open-photo", "read_artifact", { artifact_id: upload.id })
      : !observed("ask-display") ? call("ask-display", "ask_user", { question: "Continue?", options: ["Yes", "No"] })
      : { role: "assistant", content: "Image reviewed." };
    modelReply(response, body, message, { id: randomUUID(), model: "restart-fixture" });
  });
  const launch = () => launchStack(t, {
    model: { name: "restart-fixture", url }, database,
    tokens: { api: "image-restart-owner-fixture", worker: "image-restart-worker-fixture" },
    env: { worker: { HYPERBOT_MODEL_ACCEPTS_IMAGES: "1" } },
  });
  let { worker, server, client } = await launch();
  const bot = await client.createBot("Reader", "Read attachments.", { enabledTools: ["ask_user"] });
  const chat = await client.createConversation(bot.id);
  upload = await client.uploadArtifact("sample.png", new Blob([image]), "photo");
  const { runs: [run] } = await client.postMessage(chat.id, { input: "Read the image and ask whether to continue.", artifactIds: [upload.id] }, "image-review");
  let action;
  const deadline = AbortSignal.timeout(10_000);
  while (!(action = (await client.listActions(run.id))[0])) {
    const { state, error } = await client.getRun(run.id);
    assert(["running", "queued", "waiting_user"].includes(state), `${state}: ${error}; ${worker.diagnostics()}`);
    await sleep(40, undefined, { signal: deadline });
  }
  assert(requests[1].some(({ content }) => Array.isArray(content)
    && content.some((part) => part.image_url?.url === dataUrl)));
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  const checkpoint = db.prepare("SELECT value FROM agent_windows WHERE run_id = ? AND key LIKE '%:state'").get(run.id).value;
  assert(checkpoint.includes("hyperbot-tool-image:"));
  assert(checkpoint.length < 100_000);
  assert.equal(db.prepare("SELECT count(*) AS total FROM tool_result_images").get().total, 1);
  await stop(server.child);
  await stop(worker.child);
  ({ worker, server, client } = await launch());
  await client.resolveAction(action.id, { decision: "answer", text: "Yes" });
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(result.output, "Image reviewed.", worker.diagnostics());
  assert.equal(requests.length, 3);
  assert(!JSON.stringify(requests.at(-1)).includes("data:image/"), "the model already saw those pixels before the pause");
  assert.equal(db.prepare("SELECT count(*) AS total FROM tool_result_images").get().total, 0);
});

test("a downloaded binary image reaches the vision model only on a scoped read", { timeout: 35_000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-web-image-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const extension = join(folder, "web-image.mjs");
  await writeFile(extension, `
    import { agentServices } from ${JSON.stringify(new URL("../../packages/core/dist/index.js", import.meta.url).href)};
    import { webSearchService, webSearchToolPlugin } from ${JSON.stringify(new URL("../../packages/web-search/dist/index.js", import.meta.url).href)};
    const web = webSearchToolPlugin();
    const source = { async downloadPublicFile() {
      return { status: "ok", name: "chart.PNG", bytes: Buffer.from("${png}", "base64") };
    } };
    export default { apiVersion: 1, id: "fixture-web-image", version: "1", plugins: [{
      id: "fixture-search", version: "1", provides: [webSearchService],
      activate(host) { host.provide(webSearchService, { id: "fixture", async search() { throw Error(); } }); }
    }, { ...web, activate(host) {
      return web.activate({ ...host, get: service => service.id === agentServices.runtime.id ? source : host.get(service) });
    } }] };
  `);
  const images = [];
  const { url } = await startFakeModel(t, (body, response) => {
    const results = body.messages.filter(message => message.role === "tool");
    images.push(body.messages.flatMap(({ content }) => Array.isArray(content)
      ? content.flatMap(part => part.image_url?.url ? [part.image_url.url] : []) : []));
    const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [
      { id: name, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] });
    const message = !results.length ? call("download_public_file", { url: "https://example.org/chart.png" })
      : results.length === 1 ? call("read_artifact", { artifact_id: results[0].content.match(/^Artifact ID: ([a-f0-9-]{36})/)[1] })
      : { role: "assistant", content: "Finished." };
    modelReply(response, body, message, { id: randomUUID(), model: "download-fixture" });
  });
  const { client } = await launchStack(t, {
    model: { name: "download-fixture", url }, database: ":memory:", profile: await writeProfile(folder, [extension]),
    env: { worker: { HYPERBOT_MODEL_ACCEPTS_IMAGES: "1" } },
  });
  const bot = await client.createBot("Researcher", "Read the chart.", { enabledTools: ["web_search"] });
  const note = await client.uploadArtifact("brief.txt", new Blob(["Inspect the linked chart."]), "brief");
  const run = await client.createRun(bot.id, "Inspect the chart.", randomUUID(), { artifactIds: [note.id] });
  const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(15_000));
  assert.equal(final.state, "succeeded", final.error);
  const [file] = await client.listArtifacts(run.id);
  assert.deepEqual([file.name, file.mediaType], ["chart.PNG", "application/octet-stream"]);
  assert.deepEqual(images, [[], [], ["data:image/png;base64," + png]]);
  await assert.rejects(client.artifactImage(file.id), { status: 415 });
});

test("binary image inspection checks authorization, size and signature before returning bytes", async () => {
  const id = randomUUID();
  const file = { id, name: "figure.png", size: 0, mediaType: "application/octet-stream" };
  let bytes = Buffer.from(png, "base64");
  let reads = 0, authorized = false;
  const store = {
    authorizedInputArtifacts: () => authorized ? [file] : [],
    inputArtifactContextAvailable: () => authorized,
    tools: { artifacts: () => [], readContent() { reads++; return bytes; } },
  };
  const reader = new AttachmentTools(store, {});
  const read = () => reader.execute({}, { artifact_id: id }, { runId: "run", signal: AbortSignal.timeout(5000) });
  file.size = bytes.length;
  await assert.rejects(read(), /unavailable to this task/);
  authorized = true;
  file.size = maxUploadBytes + 1;
  assert.equal((await read()).image, undefined);
  file.size = bytes.length;
  file.name = "figure.bin";
  assert.equal((await read()).image, undefined);
  assert.equal(reads, 0);
  for (const name of ["figure.JPG", "figure.jpeg", "figure.webp"]) {
    file.name = name;
    assert.equal((await read()).image, undefined);
  }
  file.name = "figure.PNG";
  assert.deepEqual((await read()).image, bytes);
  bytes = Buffer.from("not an image");
  file.size = bytes.length;
  assert.equal((await read()).image, undefined);
  bytes = Buffer.from(png, "base64");
  file.size = bytes.length;
  const custom = new AttachmentTools(store, {}, { supports: () => true, read: async () => ({ text: "custom", nextOffset: null }) });
  const result = await custom.execute({}, { artifact_id: id }, { runId: "run", signal: AbortSignal.timeout(5000) });
  assert.equal(JSON.parse(result.content).text, "custom");
  assert.equal(file.mediaType, "application/octet-stream");
});

for (const vision of [true, false]) {
  test(`group image reaches a terminal state with ${vision ? "an aborted vision response" : "a text-only model"}`,
    { timeout: 65_000 }, async t => {
      let image, aborted = 0, notice = false;
      const { url } = await startFakeModel(t, (body, response) => {
        const tool = body.messages.findLast(message => message.role === "tool");
        const pixels = body.messages.some(({ content }) => Array.isArray(content)
          && content.some(part => part.image_url?.url === `data:image/png;base64,${png}`));
        if (pixels) {
          aborted++;
          response.destroy();
          return;
        }
        if (tool) notice = tool.content.includes("The selected model cannot see this image.");
        const message = !body.stream ? { role: "assistant", content: '{"decision":"respond","effort":"quick","reason":"fixture"}' }
          : !tool ? { role: "assistant", content: null, tool_calls: [{ id: "group-image", type: "function",
            function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: image.id }) } }] }
            : { role: "assistant", content: notice ? "Cannot view this image." : "Missing notice." };
        modelReply(response, body, message, { id: randomUUID(), model: "group-image" });
      });
      const { client } = await launchStack(t, {
        model: { name: "group-image", url }, database: ":memory:", profile: "application",
        tokens: { api: "group-image-owner-fixture", worker: "group-image-worker-fixture" },
        env: { worker: { HYPERBOT_MODEL_ACCEPTS_IMAGES: vision ? "1" : "0" } },
      });
      const bot = await client.createBot("Reader", "Read the image.");
      const group = await client.createGroup("Images");
      await client.addGroupMember(group.id, "bot", bot.id);
      image = await client.uploadArtifact("group.png", new Blob([Buffer.from(png, "base64")]), "photo", group.id);
      const { runs: [run] } = await client.postGroupMessage(group.id, {
        input: "What do you see?", artifactIds: [image.id], mentionedBotIds: [bot.id],
      }, "ask");
      const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(40_000));
      assert.equal(aborted > 0, vision);
      assert.equal(notice, !vision);
      if (vision) {
        assert.equal(done.state, "failed");
        assert.deepEqual([done.error, done.lastModelFailure], ["execution_failed", "model_transport"]);
      } else {
        assert.deepEqual([done.state, done.output], ["succeeded", "Cannot view this image."]);
      }
      const page = await client.groupChat(group.id);
      assert.equal(page.runs.find(entry => entry.run.id === run.id).run.state, done.state);
      assert.equal(page.messages.filter(message => message.authorKind === "bot").length, vision ? 0 : 1);
    });
}
