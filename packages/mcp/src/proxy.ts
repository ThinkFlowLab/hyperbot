import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { secretRedactor, type McpEndpoint } from "@hyperbot/core";

export type AuthorizationSource = (refresh: boolean, signal: AbortSignal) => Promise<string>;

export async function loopback(upstream: McpEndpoint, lifetime: AbortSignal, resolve?:
  (refresh: boolean, signal: AbortSignal) => Promise<string | { authorization: string; redact(text: string): string }>) {
  lifetime.throwIfAborted();
  const authorization = "Bearer " + randomUUID();
  const endpoint = new URL(upstream.url);
  const routes = new Map([["/mcp", endpoint]]);
  const server = createServer((req, res) => {
    void forward(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
  });
  const close = () => { server.close(); server.closeAllConnections(); };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  lifetime.addEventListener("abort", close, { once: true });
  const address = server.address();
  if (lifetime.aborted || !address || typeof address === "string") {
    close();
    throw new Error("MCP listener unavailable");
  }
  const url = "http://127.0.0.1:" + address.port + "/mcp";
  async function forward(req: IncomingMessage, res: ServerResponse) {
    const target = routes.get(req.url ?? "");
    const method = req.method ?? "";
    if (!target || req.headers.authorization !== authorization || lifetime.aborted ||
        !(target === endpoint ? ["GET", "POST", "DELETE"].includes(method) : method === "POST")) {
      res.writeHead(403).end();
      return;
    }
    const disconnect = new AbortController();
    res.on("close", () => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal, lifetime, AbortSignal.timeout(60000)]);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 2_097_152) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const body = method === "POST" ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const key of ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
      const value = req.headers[key];
      if (typeof value === "string") headers.set(key, value);
    }
    const secrets = [...endpoint.searchParams.values()];
    const scrubbers: ((text: string) => string)[] = [];
    async function send(refresh: boolean) {
      const resolved = resolve ? await resolve(refresh, signal) : upstream.authorization;
      const auth = typeof resolved === "object" ? resolved.authorization : resolved;
      if (typeof resolved === "object") scrubbers.push(resolved.redact);
      signal.throwIfAborted();
      if (resolve && !auth) throw new Error("Missing authorization");
      if (auth) {
        headers.set("authorization", auth);
        secrets.push(auth, auth.replace(/^\S+\s+/, ""));
      }
      return fetch(target!, { method, headers, body, signal, redirect: "error" });
    }
    let response = await send(false);
    if (response.status === 401 && resolve) {
      await response.body?.cancel();
      response = await send(true);
    }
    const scrub = secretRedactor(secrets);
    const redact = (text: string) => scrubbers.reduce((value, clean) => clean(value), scrub(text));
    for (const key of ["content-type", "mcp-session-id", "mcp-protocol-version"]) {
      const value = response.headers.get(key);
      if (value) res.setHeader(key, redact(value));
    }
    res.writeHead(response.status);
    if (!response.body) return void res.end();
    const events = response.headers.get("content-type")?.startsWith("text/event-stream");
    let pending = "";
    const decoder = new TextDecoder();
    for await (const bytes of response.body) {
      pending += decoder.decode(bytes, { stream: true });
      if (pending.length > 4_194_304) throw new Error("MCP response too large");
      if (!events) continue;
      const records = pending.split(/\r?\n\r?\n/);
      pending = records.pop()!;
      for (let record of records) {
        if (/^event: *endpoint\s*$/m.test(record)) {
          const data = record.match(/^data: *(.+)$/m);
          const next = new URL(data?.[1] ?? "", target);
          if (!data || next.origin !== endpoint.origin || next.username || next.password || routes.size > 64) {
            throw new Error("Invalid SSE endpoint");
          }
          const path = "/" + randomUUID();
          routes.set(path, next);
          res.once("close", () => routes.delete(path));
          record = "event: endpoint\ndata: " + path;
        } else record = redact(record);
        if (!res.write(record + "\n\n")) await once(res, "drain", { signal });
      }
    }
    res.end(redact(pending + decoder.decode()));
  }
  return { name: upstream.name, transport: upstream.transport, url, authorization };
}
