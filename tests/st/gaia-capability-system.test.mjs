import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply } from "../support/openai.mjs";
import { spawnApi, start, stop } from "../support/process.mjs";
import { writeProfile } from "../support/profiles.mjs";

const model = "gaia-capability-fixture";
const source = "https://research.example.test";
const fixturePdf = Buffer.from("%PDF-1.6\nsynthetic public document\n");
const answer = (content) => ({ role: "assistant", content });
const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [
  { id: "fixture-call", type: "function", function: { name, arguments: JSON.stringify(args) } },
] });

test("GAIA Python reader boundaries cover native extraction, archive scope and cancellation", { timeout: 95_000 }, async t => {
  // The full suite includes multiple isolated cold starts and a 60s child deadline.
  // Keep the per-operation deadlines in Python. Verbose output identifies a stalled test.
  const { stderr } = await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
    ["tests/support/worker-readers.test.py", "-v", "--durations", "5"], { timeout: 90_000 });
  for (const [, seconds, name] of stderr.matchAll(/^(\d+\.\d+)s +([a-z0-9_]+) /gm)) {
    t.diagnostic(`Reader test ${name} took ${seconds}s`);
  }
});

async function nativeSystem(t, respond, { webpageFixture = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-gaia-capability-"));
  const events = [];
  let worker, api;
  const upstream = createServer(async (req, res) => {
    try {
      if (req.method === "GET") {
        events.push(req.url);
        if (req.url === "/interrupted") {
          if (events.filter(path => path === req.url).length === 1) {
            return res.writeHead(200, { "content-type": "text/plain", "content-length": 200, connection: "close" })
              .end("incomplete body");
          }
          return res.writeHead(200, { "content-type": "text/plain" }).end("Complete shipping notice received.");
        }
        if (req.url === "/update") {
          return res.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
            .end("Provisional route: Pine Quay.\n" + '🚢 "Route"\n'.repeat(1400) + "Final correction: Cedar Quay.");
        }
        if (req.url === "/page") {
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
            .end(`<html><title>Public shipping notice</title><body>
              <article><p>Verified shipping mark GAIA-407.</p></article>
              <article><p>Correction: route via <a href="/port">Alder Quay</a>.</p></article>
              <article><table><caption>Cargo (kg)</caption>
                <tr><th>Region</th><th>Port</th><th>Mass</th></tr>
                <tr><td rowspan="2">North</td><td>Pine</td><td>0</td></tr>
                <tr><td>Alder</td><td>84</td></tr></table>
                <a href="${source}/inventory"><img src="/report.svg" alt="Berths"></a>
                <table><tr><th>Pine</th><td><img alt="Closed" src="/red.png"></td></tr></table></article>
              <aside><article>Unrelated route</article></aside></body></html>`);
        }
        if (req.url === "/cargo.csv") {
          return res.writeHead(200, { "content-type": "application/octet-stream" }).end("port,mass\nPine,42");
        }
        if (req.url === "/inventory") {
          return res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end('{"berths":7}');
        }
        if (req.url === "/manifest") {
          return res.writeHead(200, { "content-type": "application/octet-stream",
            "content-disposition": 'attachment; filename="' + "shipping-".repeat(8) + 'data.csv"' }).end("port,mass\nFir,37");
        }
        if (req.url === "/station.jsonld") {
          return res.writeHead(200, { "content-type": "application/ld+json" })
            .end(JSON.stringify({ name: "Alder", berths: 0 }));
        }
        if (req.url === "/data.pdf") {
          return res.writeHead(200, { "content-type": "application/pdf", "content-disposition": 'attachment; filename="reference.pdf"' })
            .end(fixturePdf);
        }
        return res.writeHead(429).end();
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      const offered = (body.tools ?? []).map(({ function: definition }) => definition.name);
      const replies = body.messages.filter(({ role }) => role === "tool");
      const input = body.messages.findLast(({ role }) => role === "user")?.content;
      const message = respond({ input, offered, replies, tools: body.tools });
      modelReply(res, body, message, { id: randomUUID(), model });
    } catch (error) {
      t.diagnostic(String(error));
      res.writeHead(500).end();
    }
  });
  t.after(async () => {
    try {
      if (api) await stop(api.child);
      if (worker) await stop(worker.child);
    } finally {
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  let workerPath = "packages/agent-core/worker/worker.py";
  const extensions = [];
  if (webpageFixture) {
    // Replace only the HTTP transport for exact fixture URLs. Keep the actual Worker API,
    // parser subprocess, text extraction and file validation. Other URLs use the normal guard.
    const workerDirectory = new URL("../../packages/agent-core/worker/", import.meta.url);
    workerPath = join(directory, "fixture-worker.py");
    await writeFile(workerPath, `
import sys
from contextlib import asynccontextmanager
from urllib.parse import urlsplit
sys.path.insert(0, ${JSON.stringify(decodeURIComponent(workerDirectory.pathname))})
import aiohttp
import webpage_reader
from worker import main

original = webpage_reader.public_response
routes = ${JSON.stringify(["/page", "/update", "/limited", "/data.pdf", "/interrupted", "/station.jsonld", "/cargo.csv",
  "/inventory", "/manifest"].map(path => source + path))}

@asynccontextmanager
async def fixture_response(url, timeout, **options):
    if url not in routes:
        async with original(url, timeout, **options) as response:
            yield response
        return
    async with aiohttp.ClientSession() as session:
        async with session.get(${JSON.stringify(upstreamUrl)} + urlsplit(url).path) as response:
            if response.status != 200:
                raise webpage_reader.PublicResponseError("http_status", response.status)
            yield response

webpage_reader.public_response = fixture_response
main()
`);
    const plugin = join(directory, "fixture-web-extension.mjs");
    await writeFile(plugin, `
import { webSearchService, webSearchToolPlugin } from ${JSON.stringify(new URL("../../packages/web-search/dist/index.js", import.meta.url).href)};
export default { apiVersion: 1, id: "fixture-web", version: "1", plugins: [{
  id: "fixture-web-provider", version: "1", provides: [webSearchService], activate(host) {
    host.provide(webSearchService, { id: "fixture", async search() { return { status: "ok", sources: [] }; } });
  }
}, webSearchToolPlugin({ nativeReader: true })] };
`);
    extensions.push(plugin);
  }
  const workerToken = randomUUID();
  const apiToken = randomUUID();
  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", workerPath, {
    HYPERBOT_MODEL: model, HYPERBOT_MODEL_KEY: "local-fixture", HYPERBOT_MODEL_URL: upstreamUrl + "/v1",
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
  }, "Hyperbot worker listening at ");
  api = await spawnApi(t, worker, { api: apiToken, worker: workerToken }, join(directory, "state.sqlite"), {
    HYPERBOT_PROFILE: await writeProfile(directory, extensions, ["desktop-cua"], "personal"), HYPERBOT_COMPOSIO_API_KEY: "", DEEPSEEK_API_KEY: "",
  });
  return { client: new HyperbotClient(api.address, apiToken), events };
}

async function finish(client, task) {
  const run = await client.waitForRun(task.id, undefined, AbortSignal.timeout(20_000));
  assert.equal(run.state, "succeeded", run.error);
  return run;
}

test("GAIA SDK reads native web evidence and downloads a scoped public file", { timeout: 55_000 }, async (t) => {
  const receipts = [];
  const readerHints = [];
  let priorFile;
  const { client, events } = await nativeSystem(t, ({ input, offered, replies, tools: catalog }) => {
    if (input.includes("different task")) {
      if (!offered.includes("read_artifact")) return answer("Missing reader");
      if (!replies.length) return call("read_artifact", { artifact_id: priorFile });
      return answer(JSON.parse(replies[0].content).error ?? "Unexpected access");
    }
    if (input.includes("same task")) {
      const batch = input.includes("batch");
      const csv = input.includes("CSV");
      if (!replies.length) {
        const reader = catalog?.find(tool => tool.function.name === "read_artifact");
        readerHints.push(reader?.function.description);
        if (batch) return call("fetch_webpage", { urls: [source + "/page"] });
        const path = input.includes("inventory") ? "/inventory" : input.includes("manifest") ? "/manifest"
          : csv ? "/cargo.csv" : "/station.jsonld";
        return call("download_public_file", { url: source + path });
      }
      if (!offered.includes("read_artifact")) return answer("Missing reader");
      if (replies.length === 1) {
        const artifact_id = /^Artifact ID: ([a-f0-9-]{36})/.exec(replies[0].content)?.[1];
        if (!artifact_id) return answer("Missing file");
        const next = call("read_artifact", { artifact_id });
        next.tool_calls[0].id = "read-created";
        return next;
      }
      const file = JSON.parse(replies.at(-1).content);
      if (!file.text) return answer("Missing content");
      if (csv) return answer(file.text.split("\n")[1].split(",")[1]);
      const data = JSON.parse(file.text);
      return answer(batch ? data[0].untrustedPage.text.match(/Correction: route via\s+\[([^\]]+)\]/)?.[1] : String(data.berths));
    }
    if (input.includes("interrupted")) {
      const last = replies.length && JSON.parse(replies.at(-1).content);
      if (last && (!last.retryable || replies.length >= 2)) return answer(last.untrustedPage?.text ?? "Unavailable");
      const next = call("fetch_webpage", { url: source + "/interrupted" });
      next.tool_calls[0].id = "attempt-" + replies.length;
      return next;
    }
    if (input.includes("cargo")) {
      if (!replies.length) return call("fetch_webpage", { url: source + "/page" });
      const { text } = JSON.parse(replies.at(-1).content).untrustedPage;
      const row = text.split("\n").find(line => line.includes("Alder |"));
      const mass = row?.split(" | ")[2];
      const unit = text.match(/Cargo \((\w+)\)/)?.[1];
      const status = text.match(/Pine \| (Closed|Open)/)?.[1];
      const link = text.match(/\[Berths\]\(([^)]*)\)/)?.[1];
      return answer(mass && unit ? [mass + " " + unit, status, link].join(", ") : "Missing cargo data");
    }
    if (input.includes("correction")) {
      if (!replies.length) return call("fetch_webpage", { url: source + "/page" });
      const { untrustedPage } = JSON.parse(replies.at(-1).content);
      return answer(untrustedPage.text.match(/Correction: route via\s+\[([^\]]+)\]/)?.[1] ?? "Missing correction");
    }
    if (replies.length) {
      receipts.push(replies[0].content);
      return answer("Checked the returned evidence.");
    }
    const tools = offered.filter(name => ["fetch_webpage", "download_public_file"].includes(name));
    if (!tools.length) return answer("No research tools granted.");
    assert.deepEqual(tools.sort(), ["download_public_file", "fetch_webpage"]);
    if (input.includes("binary")) return call("download_public_file", { url: source + "/data.pdf" });
    return call("fetch_webpage", { urls: [source + "/page", source + "/limited", "http://127.0.0.1/denied"] });
  }, { webpageFixture: true });
  const granted = await client.createBot("Researcher", "Read the requested source.");
  const ungranted = await client.createBot("Limited", "Read the requested source only when authorized.", { enabledTools: [] });
  for (const name of ["web_search", "fetch_webpage"]) await client.setBotTool(granted.id, name, true);
  const blocked = await client.createRun(ungranted.id, "Read the page.", randomUUID());
  assert.equal((await finish(client, blocked)).output, "No research tools granted.");
  assert.deepEqual(events, []);
  const read = await client.createRun(granted.id, "Read the batch.", randomUUID());
  await finish(client, read);
  const [batch] = await client.listArtifacts(read.id);
  assert.equal(batch.name, "web-pages.json");
  const pages = await (await client.downloadArtifact(batch.id)).json();
  assert.equal(pages[0].status, "ok");
  assert.match(pages[0].untrustedPage.text, /GAIA-407/);
  assert.match(pages[0].untrustedPage.text, /Cargo \(kg\)\s+Region \| Port \| Mass\s+North \| Pine \| 0\s+\[same as above\] \| Alder \| 84/);
  assert.match(pages[0].untrustedPage.text, /Correction: route via\s+\[Alder Quay\]/);
  assert.ok(pages[0].untrustedPage.text.includes("[Berths](" + source + "/inventory)"));
  assert.match(pages[0].untrustedPage.text, /Pine \| Closed/);
  assert.doesNotMatch(pages[0].untrustedPage.text, /report\.svg|red\.png/);
  assert.doesNotMatch(pages[0].untrustedPage.text, /Unrelated route/);
  assert.deepEqual(pages.slice(1).map(({ status, reason, httpStatus, untrustedPage }) =>
    ({ status, reason, httpStatus, untrustedPage })), [
    { status: "unavailable", reason: "http_status", httpStatus: 429, untrustedPage: null },
    { status: "unavailable", reason: "invalid_source", httpStatus: undefined, untrustedPage: null },
  ]);
  assert.match(receipts[0], /"httpStatus":429/);

  const download = await client.createRun(granted.id, "Download the binary file.", randomUUID());
  await finish(client, download);
  const [file] = await client.listArtifacts(download.id);
  assert.equal(file.name, "reference.pdf");
  assert.deepEqual(Buffer.from(await (await client.downloadArtifact(file.id)).arrayBuffer()), fixturePdf);
  assert.deepEqual(events.sort(), ["/data.pdf", "/limited", "/page"]);
  const interrupted = await client.createRun(granted.id, "Check the interrupted page.", randomUUID());
  assert.equal((await finish(client, interrupted)).output, "Complete shipping notice received.");
  assert.deepEqual(events.slice(3), ["/interrupted", "/interrupted"]);
  const notice = await client.createRun(granted.id, "Check the route correction.", randomUUID());
  assert.equal((await finish(client, notice)).output, "Alder Quay");
  assert.deepEqual(events.slice(5), ["/page"]);
  const cargo = await client.createRun(granted.id, "Find the Alder cargo mass and unit, Pine status and berths link.", randomUUID());
  assert.equal((await finish(client, cargo)).output, "84 kg, Closed, " + source + "/inventory");
  assert.deepEqual(events.slice(6), ["/page"]);

  priorFile = batch.id;
  const separate = await client.createRun(granted.id, "Read the batch from a different task.", randomUUID());
  assert.equal((await finish(client, separate)).output, "artifact_out_of_scope");
  const results = [];
  for (const [tool, request] of [["fetch_webpage", "batch"], ["web_search", "download"], ["web_search", "CSV"],
    ["web_search", "inventory"], ["web_search", "CSV manifest"]]) {
    const bot = await client.createBot("Read " + request, "Inspect the file in the original task.");
    await client.setBotTool(bot.id, tool, true);
    const run = await client.createRun(bot.id, `Read the ${request} in the same task.`, randomUUID());
    results.push((await finish(client, run)).output);
  }
  assert.deepEqual(events.slice(7), ["/page", "/station.jsonld", "/cargo.csv", "/inventory", "/manifest"]);
  assert.deepEqual(results, ["Alder Quay", "0", "42", "7", "37"]);
  assert.equal(readerHints.length, 5);
  for (const text of readerHints) {
    assert.match(text, /JSON-LD/);
    assert.match(text, /Artifact ID/);
  }
});

test("GAIA SDK delivers sandbox output once after approval and honors denial", {
  timeout: 80_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async (t) => {
  let artifactId;
  const { client } = await nativeSystem(t, ({ offered, replies, tools }) => {
    if (replies.length) return answer(replies[0].content.includes("Artifact ID:") ? "Report prepared." : "Report declined.");
    assert(offered.includes("sandbox_python_file"));
    const fileTool = tools.find(tool => tool.function.name === "sandbox_python_file");
    assert.match(fileTool.function.parameters.properties.artifact_ids.description, /inputs\/1-\*/);
    return call("sandbox_python_file", { artifact_ids: [artifactId], filename: "total.txt", delivery: "conversation", code: [
      "import csv, os",
      "from pathlib import Path",
      "assert os.geteuid() != 0",
      "path = Path(os.environ['HB_INPUT_1'])",
      "assert path == Path('inputs/1-input.csv').resolve() and 'HB_INPUT_2' not in os.environ",
      "os.chdir('output')",
      "with path.open() as source:",
      "    total = sum(int(row['value']) for row in csv.DictReader(source))",
      "Path('total.txt').write_text(str(total))",
    ].join("\n") });
  });
  const bot = await client.createBot("Calculator", "Calculate the total and return a report.");
  await client.setBotTool(bot.id, "sandbox_python_file", true);
  const artifact = await client.uploadArtifact("input.csv", new Blob(["value\n3\n7\n"]), randomUUID());
  artifactId = artifact.id;
  for (const decision of ["deny", "approve"]) {
    const task = await client.createRun(bot.id, "Prepare the report.", randomUUID(), { artifactIds: [artifactId] });
    const signal = AbortSignal.timeout(15_000);
    let approval;
    while (!approval) {
      [approval] = await client.listActions(task.id);
      if (!approval) await sleep(40, undefined, { signal });
    }
    assert.equal(approval.toolName, "sandbox_python_file");
    assert.deepEqual(await client.listArtifacts(task.id), []);
    const resolved = await client.resolveAction(approval.id, { decision });
    if (decision === "approve") assert.deepEqual(await client.resolveAction(approval.id, { decision }), resolved);
    const result = await finish(client, task);
    const files = await client.listArtifacts(task.id);
    if (decision === "deny") {
      assert.equal(result.output, "Report declined.");
      assert.deepEqual(files, []);
    } else {
      assert.equal(result.output, "Report prepared.");
      assert.deepEqual(files.map(file => file.name), ["total.txt"]);
      assert.equal(await (await client.downloadArtifact(files[0].id)).text(), "10");
    }
  }
});

test("the SDK can read a later source's final correction in one native attachment call", { timeout: 35_000 }, async t => {
  let reads = 0;
  const { client, events } = await nativeSystem(t, ({ replies }) => {
    if (!replies.length) return call("fetch_webpage", { urls: [source + "/page", source + "/update"] });
    if (replies.length === 1) {
      const receipt = replies[0].content;
      const artifact_id = receipt.match(/^Artifact ID: ([a-f0-9-]{36})/)[1];
      const { pages } = JSON.parse(receipt.slice(receipt.indexOf("\n") + 1));
      if (pages[1].truncated || !pages[1].tail_offset) return answer("Missing final window");
      reads++;
      const next = call("read_artifact", { artifact_id, offset: pages[1].tail_offset });
      next.tool_calls[0].id = "read-update";
      return next;
    }
    const last = JSON.parse(replies.at(-1).content);
    return answer(last.next_offset === null ? last.text.match(/Final correction: ([^.]+)/)?.[1] : "Incomplete");
  }, { webpageFixture: true });
  const bot = await client.createBot("Notices", "Use the saved updates.");
  await client.setBotTool(bot.id, "fetch_webpage", true);
  const run = await client.createRun(bot.id, "Check the end of the second notice.", randomUUID());
  assert.equal((await finish(client, run)).output, "Cedar Quay");
  assert.equal(reads, 1);
  assert.deepEqual(events.sort(), ["/page", "/update"]);
});

test("GAIA SDK delivers sandbox Bash drafts exactly after approval and keeps them private across runs", {
  timeout: 150_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const name = "fix.patch", format = "text";
  const text = "--- a/code.py\n+++ b/code.py\n@@ -1 +1 @@\n-print(42)\n+print('✓')\n";
  let id, replay = false;
  const { client } = await nativeSystem(t, ({ replies }) => {
    const invoke = (tool, args) => {
      const next = call(tool, args);
      next.tool_calls[0].id = "draft-" + replies.length;
      return next;
    };
    if (!replay && !replies.length) return invoke("sandbox_bash", {
      code: "cat > output/fix.patch <<'PATCH'\n" + text + "PATCH", intermediate_filename: name,
    });
    if (!replay && replies.length === 1) {
      id = replies[0].content.match(/Artifact ID: ([a-f0-9-]+)/)?.[1];
      assert.ok(id);
      return invoke("sandbox_bash", { artifact_ids: [id], code: "git apply --stat inputs/1-fix.patch" });
    }
    if (!replay && replies.length === 2) assert.match(replies[1].content, /1 insertion/);
    if (replies.length === (replay ? 0 : 2)) return invoke("save_text_artifact", { name, format, source_artifact_id: id });
    return answer("Done.");
  });
  const bot = await client.createBot("Editor", "Deliver the tested patch.", { enabledTools: ["save_text_artifact"] });
  for (const decision of ["deny", "approve"]) {
    const task = await client.createRun(bot.id, "Prepare a diff.", randomUUID());
    const signal = AbortSignal.timeout(60_000);
    for (;;) {
      const current = await client.getRun(task.id, signal);
      if (current.state === "waiting_user") break;
      assert(["queued", "running"].includes(current.state), current.error ?? current.state);
      await sleep(100, undefined, { signal });
    }
    const [approval] = await client.listActions(task.id);
    assert.equal(approval.toolName, "save_text_artifact");
    assert.deepEqual(approval.parameters, { name, format, text });
    assert.deepEqual(await client.listArtifacts(task.id), []);
    await client.resolveAction(approval.id, { decision });
    await finish(client, task);
    const files = await client.listArtifacts(task.id);
    assert.deepEqual(files.map(f => f.name), decision === "deny" ? [] : [name]);
    if (decision === "approve") assert.equal(await (await client.downloadArtifact(files[0].id)).text(), text);
  }
  replay = true;
  const task = await client.createRun(bot.id, "Reuse a previous private draft.", randomUUID());
  await finish(client, task);
  assert.deepEqual(await client.listActions(task.id), []);
  assert.deepEqual(await client.listArtifacts(task.id), []);
});

test("GAIA SDK task Bash retains a local module only for the current run", {
  timeout: 120_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const { client } = await nativeSystem(t, ({ replies, tools }) => {
    const bash = tools.find(tool => tool.function.name === "sandbox_bash");
    assert.ok(bash.function.parameters.properties.workspace.enum.includes("task"));
    if (replies.length === 2) {
      const receipt = JSON.parse(replies[1].content);
      return answer(receipt.workspace === "resumed" && receipt.stdout.trim() === "42" ? "Verified" : "Lost");
    }
    const setup = "test ! -e local.js && echo 'module.exports = 42' > local.js";
    if (replies.length) {
      const receipt = JSON.parse(replies[0].content);
      assert.equal(receipt.workspace, "created");
      assert.equal(receipt.exitCode, 0);
    }
    const request = call("sandbox_bash", {
      code: replies.length ? 'node -p "require(\'./local.js\')"' : setup,
    });
    request.tool_calls[0].id = "workspace-" + replies.length;
    return request;
  });
  const bot = await client.createBot("Runner", "Test the local module.");
  for (let i = 0; i < 2; i++) {
    const task = await client.createRun(bot.id, "Verify a new local module.", randomUUID());
    const run = await client.waitForRun(task.id, undefined, AbortSignal.timeout(50_000));
    assert.equal(run.state, "succeeded", run.error);
    assert.equal(run.output, "Verified");
    assert.deepEqual(await client.listArtifacts(task.id), []);
  }
});

test("GAIA SDK task Python reuses scratch files and resets variables, outputs and the next run", {
  timeout: 120_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const { client } = await nativeSystem(t, ({ replies, tools }) => {
    const python = tools.find(tool => tool.function.name === "sandbox_python");
    assert.deepEqual(python.function.parameters.properties.workspace.enum, ["task", "fresh"]);
    if (replies.length === 2) {
      const receipt = JSON.parse(replies[1].content);
      return answer(receipt.workspace === "resumed" && receipt.exitCode === 0 && receipt.stdout.trim() === "42"
        ? "Verified" : "Lost");
    }
    if (replies.length) {
      const receipt = JSON.parse(replies[0].content);
      assert.equal(receipt.workspace, "created");
      assert.equal(receipt.exitCode, 0);
    }
    const request = call("sandbox_python", { code: "from pathlib import Path\n" + (replies.length
      ? "assert 'number' not in globals() and not Path('output/stale').exists()\nprint(Path('result').read_text())"
      : "assert not Path('result').exists()\nnumber = 42\nPath('result').write_text(str(number))\nPath('output/stale').touch()") });
    request.tool_calls[0].id = "python-scratch-" + replies.length;
    return request;
  });
  const bot = await client.createBot("Calculator", "Verify scratch file handling.");
  for (let i = 0; i < 2; i++) {
    const task = await client.createRun(bot.id, "Verify a new calculation.", randomUUID());
    const run = await client.waitForRun(task.id, undefined, AbortSignal.timeout(50_000));
    assert.equal(run.state, "succeeded", run.error);
    assert.equal(run.output, "Verified");
    assert.deepEqual(await client.listArtifacts(task.id), []);
  }
});
