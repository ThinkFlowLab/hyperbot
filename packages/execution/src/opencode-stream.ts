import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessPreview, nativeTurnDeadline, type Activity } from "./harness-stream.js";
import { HarnessFailure, type HarnessFile, type HarnessSession } from "./harness-types.js";

const failure = () => new HarnessFailure("local_harness_failed");

// Keep credentials and prompts on loopback even when the host uses a proxy.
// Do not follow redirects or share a connection pool between CLI processes.
function localRequest(port: number, path: string, signal: AbortSignal, headers?: Record<string, string>, data?: object) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, agent: false, signal, headers,
      method: data ? "POST" : "GET" }, resolve);
    req.once("error", () => reject(failure()));
    req.end(JSON.stringify(data));
  });
}

async function start(cli: string, env: NodeJS.ProcessEnv, signal: AbortSignal, directory: string) {
  const cwd = await mkdtemp(join(tmpdir(), "hyperbot-opencode-"));
  const password = randomUUID();
  const child = spawn(cli, ["serve", "--pure", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd, env: { ...env, OPENCODE_SERVER_PASSWORD: password }, stdio: ["ignore", "pipe", "ignore"],
  });
  const ready = Promise.withResolvers<number | undefined>();
  const closed = Promise.withResolvers<void>();
  let banner = "";
  child.once("error", () => ready.reject(failure()));
  child.once("close", () => {
    ready.resolve(undefined);
    void rm(cwd, { force: true, recursive: true }).then(closed.resolve, closed.resolve);
  });
  child.stdout.setEncoding("utf8").on("data", chunk => {
    if (banner.includes("\n")) return;
    banner += chunk;
    if (banner.length > 4096) return ready.reject(failure());
    if (!banner.includes("\n")) return;
    const address = /^opencode server listening on http:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(banner);
    if (address) ready.resolve(Number(address[1]));
    else ready.reject(failure());
  });
  const stop = () => {
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    return closed.promise;
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const port = await ready.promise;
    if (!port) return; // Older CLI without serve. No prompt has been sent.
    const probe = await localRequest(port, "/session", signal);
    probe.destroy();
    if (probe.statusCode !== 401) throw failure();
    const headers = {
      "x-opencode-directory": encodeURIComponent(directory),
      Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
      "Content-Type": "application/json",
    };
    return {
      cli, stop, closed: closed.promise,
      alive: () => !child.killed && child.exitCode === null && !child.signalCode,
      async request(path: string, signal: AbortSignal, data?: object) {
        if (!this.alive()) throw failure();
        const response = await localRequest(port, path, signal, headers, data);
        if (!response.statusCode || response.statusCode >= 300) {
          response.destroy();
          throw failure();
        }
        return response;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  } finally { signal.removeEventListener("abort", stop); }
}

async function consume(body: IncomingMessage, line?: (s: string) => void) {
  let pending = "", size = 0;
  const decoder = new TextDecoder("utf8", { fatal: true });
  for await (const chunk of body) {
    if ((size += chunk.length) > 4 * 1024 * 1024) throw failure();
    pending += decoder.decode(chunk, { stream: true });
    if (!line) continue;
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const data of lines) if (data.startsWith("data:")) line(data.slice(5));
  }
  if (!line) return JSON.parse(pending + decoder.decode());
}

// A warm server belongs to exactly one authorized session workspace. Eviction
// only loses startup time. The native session ID remains in Hyperbot's store.
type Server = NonNullable<Awaited<ReturnType<typeof start>>>;
export class OpenCodeServers {
  private idle = new Map<string, { server: Server; timer: NodeJS.Timeout }>();
  private active = new Set<Server>();
  private closing = new AbortController();

  private release(key: string) {
    const entry = this.idle.get(key);
    if (entry) {
      this.idle.delete(key);
      clearTimeout(entry.timer);
      return entry.server;
    }
  }

  async dispose() {
    this.closing.abort();
    for (const key of this.idle.keys()) this.release(key);
    await Promise.all([...this.active].map(s => s.stop()));
  }

  async run(cli: string, env: NodeJS.ProcessEnv, directory: string, session: HarnessSession, prompt: string, files: HarnessFile[],
            signal: AbortSignal, check: () => void, emit?: (delta: string) => void, activity?: Activity) {
    const deadline = nativeTurnDeadline(activity);
    const cancel = new AbortController();
    const abort = AbortSignal.any([signal, deadline.signal, cancel.signal, this.closing.signal]);
    const preview = harnessPreview(text => {
      try { check(); emit?.(text); } catch (error) { cancel.abort(error); }
    });
    const key = session.workspace;
    let server = this.release(key);
    try {
      if (!server?.alive() || server.cli !== cli) {
        await server?.stop();
        server = await start(cli, env, abort, directory);
        if (!server) { abort.throwIfAborted(); return; }
        this.active.add(server);
        const running = server;
        void server.closed.then(() => this.active.delete(running));
      }
      const id = session.id ?? (await consume(await server.request("/session", abort, { title: "Hyperbot" }))).id;
      if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) throw failure();
      const events = await server.request("/event", abort);
      const messages = new Set<string>(), text = new Set<string>();
      void consume(events, raw => {
        const { type, properties: p } = JSON.parse(raw);
        if (p?.sessionID !== id) return;
        if (abort.aborted) return;
        if (type === "session.status" && p.status?.type === "retry") activity?.("retrying");
        if (type === "message.part.updated" && p.part?.type === "reasoning" && messages.has(p.part.messageID))
          deadline.activity("thinking");
        if (type === "message.updated" && p.info?.role === "assistant") messages.add(p.info.id);
        if (type === "message.part.updated" && p.part?.type === "text" && !p.part.synthetic && !p.part.ignored &&
            messages.has(p.part.messageID)) text.add(p.part.id);
        if (type === "message.part.delta" && p.field === "text" && messages.has(p.messageID) && text.has(p.partID)) {
          if (typeof p.delta === "string" && p.delta) deadline.progress();
          preview.add(p.delta);
        }
      }).catch(() => cancel.abort(failure()));
      check();
      const parts: object[] = [{ type: "text", text: prompt }];
      for (const file of files) if (file.image) parts.push({ type: "file", mime: file.mediaType,
        url: "data:" + file.mediaType + ";base64," + Buffer.from(file.image).toString("base64") });
      activity?.("working");
      const result = await consume(await server.request("/session/" + id + "/message", abort, { parts }));
      if (result.info?.role !== "assistant" || result.info.sessionID !== id || result.info.error) throw failure();
      const output = result.parts.filter((p: { type: string; ignored?: boolean; synthetic?: boolean }) =>
        p.type === "text" && !p.ignored && !p.synthetic)
        .map((p: { text: string }) => p.text).join("\n\n").trim();
      if (!output || Buffer.byteLength(output) > 256 * 1024) throw failure();
      preview.end(true);
      abort.throwIfAborted();
      session.id = id;
      for (const oldest of this.idle.keys()) {
        if (this.idle.size < 2) break;
        void this.release(oldest)?.stop();
      }
      this.idle.set(key, { server, timer: setTimeout(() => { void this.release(key)?.stop(); }, 60_000).unref() });
      return output;
    } catch (error) {
      await server?.stop();
      if (deadline.signal.aborted && abort.reason === deadline.signal.reason) throw abort.reason;
      if (cancel.signal.aborted) throw cancel.signal.reason;
      throw error;
    } finally { deadline.close(); preview.end(false); cancel.abort(); }
  }
}
