import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// A controllable native child. The test must observe the preview before
// releasing the next token, so printing a finished reply in chunks can't pass.
export async function installStream(dir, cli) {
  await writeFile(join(dir, cli), "#!" + process.execPath + "\n(" + fixture.toString() + ")()", { mode: 0o700 });
}

async function fixture() {
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const args = process.argv.slice(2);
  const event = data => console.log(JSON.stringify(data));
  const wait = async () => {
    for (let i = 0; i < 1500; i++) {
      if (fs.existsSync(process.env.HOME + "/release")) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    process.exit(1);
  };
  if (args[0] === "serve") {
    const password = process.env.OPENCODE_SERVER_PASSWORD;
    assert(password && !process.env.HYPERBOT_API_TOKEN);
    assert.deepEqual(args, ["serve", "--pure", "--hostname", "127.0.0.1", "--port", "0"]);
    const id = "ses_" + process.pid;
    let feed;
    const server = require("node:http").createServer(async (req, res) => {
      if (fs.existsSync(process.env.HOME + "/insecure")) return res.end("[]");
      if (req.headers.authorization !== "Basic " + Buffer.from("opencode:" + password).toString("base64"))
        return res.writeHead(401).end();
      if (req.url === "/session") {
        assert.equal(JSON.parse(Buffer.concat(await Array.fromAsync(req))).title, "Hyperbot");
        return res.end(JSON.stringify({ id }));
      }
      if (req.url === "/event") {
        feed = res;
        return res.writeHead(200, { "Content-Type": "text/event-stream" }).flushHeaders();
      }
      assert.equal(req.url, "/session/" + id + "/message");
      await Array.fromAsync(req);
      function send(type, data) {
        const properties = { sessionID: id, ...data };
        feed.write("data: " + JSON.stringify({ type, properties }) + "\n\n");
      }
      send("message.updated", { info: { role: "assistant", id: "m" } });
      send("message.part.updated", { part: { type: "text", messageID: "m", id: "p" } });
      const msg = { field: "text", messageID: "m", partID: "p" };
      send("message.part.delta", { ...msg, sessionID: "other", delta: "hidden" });
      send("message.part.delta", { ...msg, partID: "reasoning", delta: "hidden" });
      send("message.part.delta", { ...msg, delta: "早上好" });
      await wait();
      const parts = [{ type: "text", text: "早上好 " + id }];
      res.end(JSON.stringify({ info: { role: "assistant", sessionID: id }, parts }));
    });
    server.listen(0, "127.0.0.1", () => console.log("opencode server listening on http://127.0.0.1:" + server.address().port));
    return;
  }
  if (args[0] === "app-server") {
    assert(args.includes("analytics.enabled=false"));
    assert(args.includes("memories.use_memories=false"));
    const threadId = "thread-42", turnId = "turn-1", itemId = "item-1";
    const notify = (method, data) => event({ method, params: { threadId, turnId, ...data } });
    for await (const line of require("node:readline").createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        fs.appendFileSync(process.env.HOME + "/starts", process.pid + "\n");
        event({ id, result: {} });
      }
      if (method === "thread/start" || method === "thread/resume") {
        assert.equal(params.approvalPolicy, "never");
        assert.equal(params.sandbox, "read-only");
        if (method === "thread/resume") assert.equal(params.threadId, threadId);
        event({ id, result: { thread: { id: threadId } } });
      }
      if (method !== "turn/start") continue;
      assert.equal(params.threadId, threadId);
      event({ id, result: { turn: { id: turnId } } });
      const prompt = JSON.parse(params.input.at(-1).text.split("\n").at(-1));
      if (prompt.input.startsWith("draw")) {
        const image = fs.readFileSync(process.env.HOME + "/sample.png");
        const item = { type: "imageGeneration", status: "completed", id: "ig_1", result: image.toString("base64") };
        notify("item/completed", { item });
        if (prompt.input === "draw pair") {
          notify("item/completed", { turnId: "past", item: { ...item, id: "past" } });
          notify("item/completed", { threadId: "other", item: { ...item, id: "other" } });
          notify("item/completed", { item: { ...item, id: "bad", status: "failed" } });
          const folder = process.env.CODEX_HOME + "/generated_images/" + threadId;
          fs.mkdirSync(folder, { recursive: true });
          const savedPath = folder + "/ig_2.png";
          fs.writeFileSync(savedPath, image);
          notify("item/completed", { item: { ...item, id: "ig_2", result: undefined, fileId: "file-2", savedPath } });
        }
        if (prompt.input === "draw invalid")
          notify("item/completed", { item: { ...item, id: "bad-path", result: undefined, savedPath: process.env.HOME + "/sample.png" } });
        if (prompt.input === "draw only") {
          notify("turn/completed", { turn: { id: turnId, status: "completed", items: [item] } });
          continue;
        }
      }
      notify("item/started", { item: { type: "agentMessage", id: itemId } });
      notify("item/started", { turnId: "another", item: { type: "commandExecution" } });
      for (let i = 0; i < 50; i++) notify("item/reasoning/textDelta", { delta: "hidden" });
      notify("item/agentMessage/delta", { threadId: "another", itemId, delta: "wrong" });
      notify("item/agentMessage/delta", { itemId, delta: "早上好" });
      await wait();
      notify("item/agentMessage/delta", { itemId, delta: " 🌲" });
      notify("item/completed", { item: { type: "agentMessage", id: itemId, text: "早上好 🌲" } });
      notify("turn/completed", { turn: { id: turnId, status: "completed" } });
    }
  } else {
    assert(args.includes("--include-partial-messages"));
    const lines = require("node:readline").createInterface({ input: process.stdin });
    const first = await lines[Symbol.asyncIterator]().next();
    const { input } = JSON.parse(JSON.parse(first.value).message.content.at(-1).text.split("\n").at(-1));
    const delta = (text, type = "text_delta") => JSON.stringify({
      type: "stream_event", event: { type: "content_block_delta", delta: { type, text } },
    }) + "\n";
    process.stderr.write("hidden diagnostics");
    if (input === "new message") {
      process.stdout.write(delta("Checking…"));
      event({ type: "stream_event", event: { type: "message_start" } });
    }
    process.stdout.write(delta("hidden thinking", "thinking_delta"));
    const bytes = Buffer.from(delta("早上好"));
    const at = bytes.indexOf("早") + 1;
    process.stdout.write(bytes.subarray(0, at));
    await new Promise(resolve => setTimeout(resolve, 10));
    process.stdout.write(bytes.subarray(at));
    if (input === "progress") {
      while (!fs.existsSync(process.env.HOME + "/middle")) await new Promise(resolve => setTimeout(resolve, 10));
      process.stdout.write(delta(" 🌲"));
    }
    await wait();
    if (input === "interrupt") process.exit(1);
    if (input !== "progress") process.stdout.write(delta(" 🌲"));
    event({ type: "result", subtype: "success", result: "早上好 🌲" });
  }
}
