import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, stat, writeFile } from "node:fs/promises";
import test from "node:test";
import { harnessOutput } from "../../packages/execution/dist/harness-files.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { pdfWithText } from "../support/attachment-reader.mjs";
import { installStream } from "../support/harness-stream.mjs";
import { rgbPng } from "../support/png.mjs";
import { harnessHost, installClis } from "../support/local-harness.mjs";
import { stop } from "../support/process.mjs";

const wait = (c, run) => c.waitForRun(run.id, undefined, AbortSignal.timeout(20000));
async function send(c, chat, input, artifactIds = []) {
  const { runs } = await c.postMessage(chat.id, { input, artifactIds }, randomUUID());
  return wait(c, runs[0]);
}
async function inspect(c, chat) {
  const result = await send(c, chat, "inspect-thread");
  assert.equal(result.state, "succeeded", result.error);
  const trace = await c.runTrajectory(result.id);
  assert.equal(trace.activeStep, null);
  assert.equal(trace.spans[0].category, "context");
  assert.ok(trace.spans.some(step => step.kind === "harness" && ["starting", "resuming"].includes(step.category)));
  return JSON.parse(result.output);
}

test("all seven native CLIs resume the right private session after restart without duplicating chat history", async t => {
  const { dir, start } = await harnessHost(t);
  await installClis(dir, ["cursor-agent", "opencode", "gemini", "pi", "copilot"]);
  const first = await start("*");
  const conversations = [];
  for (const { id } of (await first.client.capabilities()).localHarnesses) {
    const bot = await first.client.createBot(id, "", { harnessId: id, enabledTools: [] });
    const chat = await first.client.createConversation(bot.id);
    const original = await inspect(first.client, chat);
    if (id === "pi" || id === "claude") assert.deepEqual(await readdir(original.cwd), []);
    else await assert.rejects(stat(original.cwd), { code: "ENOENT" });
    conversations.push({ bot, chat, original });
  }
  assert.equal(conversations.length, 7);
  await stop(first.child);
  for (const { original } of conversations) await assert.rejects(stat(original.cwd), { code: "ENOENT" });
  const { client } = await start("*");
  for (const { bot, chat, original } of conversations) {
    assert.deepEqual(await inspect(client, chat), original, bot.name);
    const fresh = await inspect(client, await client.createConversation(bot.id));
    assert.notEqual(fresh.sessionId, original.sessionId);
    assert.notEqual(fresh.cwd, original.cwd);
  }
});

test("private, group and revoked memory sessions never cross", async t => {
  const { client: c } = await (await harnessHost(t)).start();
  const bot = await c.createBot("Tea", "", { harnessId: "codex" });
  const chat = await c.createConversation(bot.id);
  const note = await c.addMemory(bot.id, "Mint", { pinned: true });
  const original = await inspect(c, chat);
  const groups = await Promise.all(["A", "B"].map(name => c.createGroup(name)));
  const groupSession = async group => {
    const { runs } = await c.postGroupMessage(group.id, { input: "inspect-thread", mentionedBotIds: [bot.id] }, randomUUID());
    return JSON.parse((await wait(c, runs[0])).output).sessionId;
  };
  for (const group of groups) await c.addGroupMember(group.id, "bot", bot.id);
  const ids = await Promise.all(groups.map(groupSession));
  assert.equal(new Set([...ids, original.sessionId]).size, 3);
  assert.deepEqual(await Promise.all(groups.map(groupSession)), ids);
  assert.equal((await inspect(c, chat)).sessionId, original.sessionId);
  await c.deleteMemory(bot.id, note.id, note.version);
  assert.notEqual((await inspect(c, chat)).sessionId, original.sessionId);
  const before = await inspect(c, chat);
  assert.equal((await send(c, chat, "fail")).state, "failed");
  assert.notEqual((await inspect(c, chat)).sessionId, before.sessionId);
});

test("authorized text attachments round trip through chat, preserve Unicode and reject paths and oversized inputs", async t => {
  const { client: c } = await (await harnessHost(t)).start();
  const bot = await c.createBot("Editor", "", { harnessId: "claude" });
  const chat = await c.createConversation(bot.id);
  const text = "薄荷茶".repeat(3000);
  const upload = (name, data) => c.uploadArtifact(name, new Blob([data]), randomUUID());
  const file = await upload("brief.md", text);
  const second = await upload("notes.csv", "name,value");
  const run = await send(c, chat, "export", [file.id, second.id]);
  assert.equal(run.output, "Saved report", run.error);
  const [report] = await c.listArtifacts(run.id);
  assert.equal(report.name, "Report.md");
  const content = await (await c.downloadArtifact(report.id)).text();
  assert.ok([text + "|name,value", "name,value|" + text].includes(content));
  const unsafe = await send(c, chat, "unsafe");
  assert.equal(unsafe.error, "local_harness_attachment_unsupported");
  assert.deepEqual(await c.listArtifacts(unsafe.id), []);
  for (const invalid of [await upload("large.txt", "a".repeat(100001)), await upload("random.bin", new Uint8Array([0, 255]))]) {
    const failed = await send(c, chat, "export", [invalid.id]);
    assert.equal(failed.error, "local_harness_attachment_unsupported");
  }
});

test("group uploads stay scoped and only published replies become downloadable by other members", async t => {
  const { client: c, address } = await (await harnessHost(t)).start();
  const bot = await c.createBot("Editor", "", { harnessId: "claude" });
  const guest = await c.createUser("Guest");
  const app = await c.createApplication("Files", ["bots", "groups"]);
  const peer = new HyperbotClient(address, await c.issueAppCredential(app.id, guest.id));
  const group = await c.createGroup("Reports");
  await c.addGroupMember(group.id, "bot", bot.id);
  const post = async (input, artifactIds = []) => {
    const { runs } = await c.postGroupMessage(group.id, { input, mentionedBotIds: [bot.id], artifactIds }, randomUUID());
    return wait(c, runs[0]);
  };
  const initial = JSON.parse((await post("inspect-thread")).output);
  await c.addGroupMember(group.id, "user", guest.id);
  assert.notEqual(JSON.parse((await post("inspect-thread")).output).sessionId, initial.sessionId);
  const file = await c.uploadArtifact("group.md", new Blob(["Group file"]), randomUUID(), group.id);
  await assert.rejects(peer.downloadArtifact(file.id), { status: 404 });
  const privateFile = await c.uploadArtifact("secret.txt", new Blob(["Private"]), randomUUID());
  await assert.rejects(post("export", [privateFile.id]), { status: 404 });
  const result = await post("export", [file.id]);
  assert.equal(result.output, "Saved report", result.error);
  const [report] = await c.listArtifacts(result.id);
  assert.equal(await (await peer.downloadArtifact(file.id)).text(), "Group file");
  await assert.rejects(peer.downloadArtifact(report.id), { status: 404 });
  await c.publishArtifact(report.id);
  assert.equal(await (await peer.downloadArtifact(report.id)).text(), "Group file");
  await c.removeGroupMember(group.id, "user", guest.id);
  for (const id of [file.id, report.id]) await assert.rejects(peer.downloadArtifact(id), { status: 404 });
});

test("native document extraction and scoped image staging work without a model or Computer", async t => {
  const { client: c } = await (await harnessHost(t, { name: "fixture", url: "http://127.0.0.1:1" })).start();
  const bot = await c.createBot("Editor", "", { harnessId: "codex" });
  const chat = await c.createConversation(bot.id);
  const pdf = await c.uploadArtifact("sample.pdf", new Blob([pdfWithText("PDF-MARKER-123")]), randomUUID());
  const run = await send(c, chat, "export", [pdf.id]);
  assert.equal(run.state, "succeeded", run.error);
  const [report] = await c.listArtifacts(run.id);
  assert.match(await (await c.downloadArtifact(report.id)).text(), /PDF-MARKER-123/);
  const image = await c.uploadArtifact("photo.png", new Blob([rgbPng(2, 2, Buffer.alloc(12))]), randomUUID());
  const result = await send(c, chat, "inspect-photo", [image.id]);
  assert.equal(result.state, "succeeded", result.error);
  await assert.rejects(stat(result.output), { code: "ENOENT" });
});

test("revoking a shared file breaks an otherwise valid private CLI session", async t => {
  const { client: c, address } = await (await harnessHost(t)).start();
  const user = await c.createUser("Host");
  const app = await c.createApplication("Host", ["bots", "groups"]);
  const host = new HyperbotClient(address, await c.issueAppCredential(app.id, user.id));
  const group = await host.createGroup("Source");
  await host.addGroupMember(group.id, "user", localOwnerId);
  const file = await host.uploadArtifact("source.md", new Blob(["Shared file"]), randomUUID(), group.id);
  await host.postGroupMessage(group.id, { input: "Source", artifactIds: [file.id] }, randomUUID());
  const bot = await c.createBot("Editor", "", { harnessId: "claude" });
  const chat = await c.createConversation(bot.id);
  const first = await send(c, chat, "inspect-thread", [file.id]);
  assert.equal(first.state, "succeeded", first.error);
  const id = JSON.parse(first.output).sessionId;
  assert.equal((await inspect(c, chat)).sessionId, id);
  await host.removeGroupMember(group.id, "user", localOwnerId);
  await assert.rejects(c.downloadArtifact(file.id), { status: 404 });
  assert.notEqual((await inspect(c, chat)).sessionId, id);
});

test("downloads require valid inline text and never treat paths as files", () => {
  const ordinary = '{"reply":"no file","path":"/tmp/report.md"}';
  assert.deepEqual(harnessOutput(ordinary), { output: ordinary, files: [] });
  const pack = (...hyperbotFiles) => JSON.stringify({ reply: "Ready", hyperbotFiles });
  const valid = { name: "结果.csv", text: "tea,薄荷" };
  const output = harnessOutput("```json\n" + pack(valid, { name: "brief.md", text: "Mint" }) + "\n```");
  assert.deepEqual(output.files, [{ ...valid, mediaType: "text/plain" },
    { name: "brief.md", text: "Mint", mediaType: "text/markdown" }]);
  for (const invalid of ["../out.md", "C:\\file.md", "/home/user/.env", "file.exe", "file.html", ".hidden.txt", "a\n.csv"]) {
    assert.throws(() => harnessOutput(pack(valid, { ...valid, name: invalid })), { code: "local_harness_attachment_unsupported" });
  }
  for (const invalid of [pack(), pack(...Array(5).fill(valid)), pack({ name: "a.md", path: "secret" }),
    pack({ ...valid, text: "茶".repeat(33334) })]) {
    assert.throws(() => harnessOutput(invalid), { code: "local_harness_attachment_unsupported" });
  }
});

test("Codex attaches only current completed images, including file references and image-only turns", async t => {
  const { dir, start } = await harnessHost(t);
  await installStream(dir, "codex");
  await writeFile(dir + "/release", "");
  const image = rgbPng(3, 2, Buffer.alloc(18, 95));
  await writeFile(dir + "/sample.png", image);
  const { client: c } = await start("codex");
  const bot = await c.createBot("Studio", "", { harnessId: "codex", enabledTools: [] });
  const chat = await c.createConversation(bot.id);
  const pair = await send(c, chat, "draw pair");
  assert.equal(pair.output, "早上好 🌲", pair.error);
  const files = await c.listArtifacts(pair.id);
  assert.deepEqual(files.map(f => f.name).sort(), ["image-1.png", "image-2.png"]);
  for (const file of files) {
    assert.equal(file.mediaType, "image/png");
    assert.deepEqual(Buffer.from(await (await c.downloadArtifact(file.id)).arrayBuffer()), image);
  }
  assert.doesNotMatch(JSON.stringify(await Array.fromAsync(c.events(pair.id))), /iVBORw0K|generated_images|file-2/);
  const next = await send(c, chat, "Hi");
  assert.equal(next.state, "succeeded");
  assert.deepEqual(await c.listArtifacts(next.id), []);
  const invalid = await send(c, chat, "draw invalid");
  assert.equal(invalid.error, "local_harness_attachment_unsupported");
  assert.deepEqual(await c.listArtifacts(invalid.id), []);

  // A valid event can exceed the ordinary 4 MiB stdio budget in base64.
  const large = rgbPng(1100, 1100, randomBytes(1100 * 1100 * 3));
  await writeFile(dir + "/sample.png", large);
  const only = await send(c, chat, "draw only");
  assert.equal(only.output, "Image attached.", only.error);
  const attachments = await c.listArtifacts(only.id);
  assert.equal(attachments.length, 1);
  const [file] = attachments;
  assert.deepEqual(Buffer.from(await (await c.downloadArtifact(file.id)).arrayBuffer()), large);
});
