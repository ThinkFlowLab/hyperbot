import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { loopback } from "../../packages/mcp/dist/proxy.js";

async function setup(t, respond, resolve) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method, headers: req.headers, url: req.url });
    respond(req, res);
  });
  const control = new AbortController();
  t.after(() => { control.abort(); server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/rpc?key=private-query";
  const config = await loopback({ name: "test", url, authorization: "Bearer private-header" }, control.signal, resolve);
  assert.doesNotMatch(JSON.stringify(config), /private|rpc/);
  const headers = { authorization: config.authorization, cookie: "ignored", "Mcp-Protocol-Version": "test", "Mcp-Session-Id": "id" };
  return { calls, control, config, headers };
}

test("only the nonce reaches the endpoint and a 401 refreshes once without forwarding cookies", async t => {
  const refreshes = [];
  const { config, headers, calls, control } = await setup(t, (req, res) => {
    if (req.headers.authorization === "Bearer stale-token") return res.writeHead(401).end();
    res.writeHead(200, { "mcp-session-id": "session", "set-cookie": "private" });
    res.end("fresh-token private-query stale-token");
  }, async refresh => { refreshes.push(refresh); return refresh ? "Bearer fresh-token" : "Bearer stale-token"; });
  assert.equal((await fetch(config.url)).status, 403);
  assert.equal((await fetch(config.url + "/other", { headers })).status, 403);
  assert.equal(calls.length, 0);
  const response = await fetch(config.url, { headers, method: "POST", body: "{}" });
  assert.equal(await response.text(), "[redacted] [redacted] [redacted]");
  assert.deepEqual(refreshes, [false, true]);
  assert.equal(response.headers.get("mcp-session-id"), "session");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(calls[1].headers.authorization, "Bearer fresh-token");
  assert.equal(calls[1].headers.cookie, undefined);
  assert.equal(calls[1].headers["mcp-protocol-version"], "test");
  assert.equal(calls[1].headers["mcp-session-id"], "id");
  control.abort();
  await assert.rejects(fetch(config.url, { headers }));
});

test("SSE rewrites same-origin endpoints and disconnect aborts upstream", { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const { config, headers, calls } = await setup(t, (req, res) => {
    if (req.method === "POST") return res.writeHead(202).end();
    res.on("close", closed.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: end");
    res.write("point\r\ndata: /messages?session=internal\r\n\r\n");
  });
  const stream = await fetch(config.url, { headers });
  const reader = stream.body.getReader();
  const record = new TextDecoder().decode((await reader.read()).value);
  assert.doesNotMatch(record, /internal/);
  const target = new URL(record.match(/data: (.+)/)[1], config.url);
  assert.equal((await fetch(target, { headers, method: "POST" })).status, 202);
  assert.equal(calls[1].url, "/messages?session=internal");
  assert.equal(calls[1].headers.authorization, "Bearer private-header");
  await reader.cancel();
  await closed.promise;
  assert.equal((await fetch(target, { headers, method: "POST" })).status, 403);
});

test("redirects, cross-origin endpoints and second unauthorized responses fail closed", async t => {
  const { config, headers, calls } = await setup(t, (req, res) => {
    if (req.method === "GET") return res.writeHead(200, { "content-type": "text/event-stream" })
      .end("event: endpoint\ndata: https://untrusted.invalid/\n\n");
    if (req.method === "DELETE") return res.writeHead(307, { location: "/next" }).end();
    res.writeHead(401).end();
  }, async () => "Bearer invalidated");
  await assert.rejects(async () => (await fetch(config.url, { headers })).text());
  assert.equal((await fetch(config.url, { method: "DELETE", headers })).status, 502);
  assert.equal((await fetch(config.url, { method: "POST", headers })).status, 401);
  assert.equal(calls.length, 4);
});
