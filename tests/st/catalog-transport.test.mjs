import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { desktopAuthority } from "../support/desktop-ca.mjs";
import { modelReply } from "../support/openai.mjs";
import { testDirectory } from "../support/process.mjs";

test("opt-in discovery shares a TLS socket with inference only for the same provider credential", async t => {
  const dir = await testDirectory(t, "catalog-tls-");
  desktopAuthority(dir);
  const calls = [];
  const server = createServer({
    cert: await readFile(join(dir, "server.pem")), key: await readFile(join(dir, "server.key")),
  }, async (request, response) => {
    calls.push({ socket: request.socket, path: request.url, auth: request.headers.authorization,
      cookie: request.headers.cookie });
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url === "/v1/models") {
      response.setHeader("Set-Cookie", "catalog=only; Path=/");
      response.end(JSON.stringify({ data: [{ id: "fixture", context_length: 32768 }] }));
    } else if (request.url === "/v1/chat/completions") {
      response.setHeader("Set-Cookie", "inference=only; Path=/");
      modelReply(response, JSON.parse(body), { role: "assistant", content: "ok" },
        { id: "completion", model: "fixture" });
    } else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", [
    "tests/support/check-catalog-transport.py", `https://127.0.0.1:${server.address().port}/v1`, join(dir, "root.pem"),
  ], { timeout: 60_000 });
  assert.deepEqual(calls.map(c => c.path), ["/v1/models", "/v1/chat/completions", "/v1/models", "/v1/models", "/v1/models"]);
  assert.deepEqual(calls.map(c => c.auth), ["Bearer first", "Bearer first", "Bearer first", "Bearer second", "Bearer first"]);
  assert.ok(calls.every(c => !c.cookie));
  assert.ok(calls[0].socket === calls[1].socket && calls[1].socket === calls[2].socket);
  assert.ok(calls[3].socket !== calls[0].socket);
  assert.ok(calls[4].socket !== calls[0].socket);
});
