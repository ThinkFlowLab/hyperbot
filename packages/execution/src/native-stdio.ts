import { harnessMcp } from "./harness-mcp.js";
import type { HarnessTools } from "./harness-tools.js";
import { codexHome } from "./codex-home.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, rm, rmdir } from "node:fs/promises";
import { maxUploadBytes } from "@hyperbot/contracts";
import type { codexImages, GeneratedImage } from "./codex-images.js";
import { codexStream } from "./codex-stream.js";
import { claudeMessage, stageImages } from "./harness-files.js";
import { assistantDelta, assistantPhase, harnessPreview, nativeTurnDeadline, type Activity, type Preview } from "./harness-stream.js";
import { HarnessFailure, type HarnessFile, type HarnessSession } from "./harness-types.js";

const failure = () => new HarnessFailure("local_harness_failed");
type Result = { output: string; sessionId?: string; generated?: ReturnType<typeof codexImages> };
type Turn = {
  receive: (line: string) => void;
  reject: (error: unknown) => void;
  unsupported?: () => void;
  success?: () => void;
};

// A process is private to one authorized workspace. Only the session ID is
// durable. Losing an idle child just means the next turn must resume from disk.
function launch(cli: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, version?: string, mcp?: Awaited<ReturnType<typeof harnessMcp>>) {
  // Codex may repeat a completed item's base64 payload in the final turn summary.
  // Keep stderr and ordinary CLIs on the original budget.
  const maxBytes = 4 * 1024 * 1024 + (args[0] === "app-server" ? Math.ceil(maxUploadBytes / 3) * 8 : 0);
  const grouped = process.platform !== "win32";
  const child = spawn(cli, args, { cwd, env, detached: grouped, stdio: "pipe" });
  const closed = Promise.withResolvers<void>();
  let current: Turn | undefined, stopped = false;
  let received = false, diagnostics = "", pending = "", bytes = 0, stderrBytes = 0;
  function stop() {
    if (!stopped) {
      stopped = true;
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try {
          if (grouped) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch { /* Already exited. */ }
      }
    }
    return closed.promise;
  }
  function failed() {
    current?.reject(failure());
    void stop();
  }
  child.once("error", failed);
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    // A CLI rejecting app-server can close stdin before reading initialize.
    if (error.code !== "EPIPE" || args[0] !== "app-server" || received) failed();
  });
  child.stdout.on("error", failed);
  child.stderr.on("error", failed);
  child.once("close", code => {
    stopped = true;
    mcp?.close();
    if (pending.trim()) {
      try { current?.receive(pending); } catch { current?.reject(failure()); }
    }
    if (code === 0 && current?.success) current.success();
    else if (args[0] === "app-server" && code && !received && /unrecognized subcommand ['"]app-server['"]/i.test(diagnostics))
      current?.unsupported?.();
    else current?.reject(failure());
    if (!version) return closed.resolve();
    void rm(cwd, { force: true, recursive: true }).then(closed.resolve, closed.resolve);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    const size = Buffer.byteLength(chunk);
    if ((stderrBytes += size) > 4 * 1024 * 1024 || (bytes += size) > maxBytes) return failed();
    if (!received && diagnostics.length < 4096) diagnostics += chunk.slice(0, 4096);
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    received = true;
    diagnostics = "";
    if ((bytes += Buffer.byteLength(chunk)) > maxBytes) return failed();
    // Accumulate large image events without rescanning the partial line per chunk.
    if (!chunk.includes("\n")) { pending += chunk; return; }
    const lines = chunk.split("\n");
    lines[0] = pending + lines[0];
    pending = lines.pop()!;
    for (const line of lines) {
      if (!current || !line.trim()) continue;
      try { current.receive(line); } catch (error) {
        current.reject(error instanceof HarnessFailure ? error : failure());
        return;
      }
    }
  });
  return {
    version, mcp, stop, closed: closed.promise, sessionId: undefined as string | undefined,
    alive: () => !stopped && child.exitCode === null && !child.signalCode,
    begin(turn: Turn) { current = turn; bytes = stderrBytes = 0; },
    end() { current = undefined; },
    sendOnce(prompt: string) { child.stdin.end(prompt); },
    write(line: string) { child.stdin.write(line); },
  };
}

type Connection = ReturnType<typeof launch>;
type Request = {
  id: string; cli: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  tools?: HarnessTools; session?: HarnessSession; prompt: string; files: HarnessFile[]; signal: AbortSignal;
  check: () => void; emit?: Preview; activity?: Activity; onImage?: (image: GeneratedImage) => void;
};

function piAnswer(message: { role: string; stopReason: string; content: { type: string; text?: string }[] }) {
  if (message?.role !== "assistant" || ["error", "aborted"].includes(message.stopReason)) throw failure();
  return message.content.filter(part => part.type === "text").map(part => part.text).join("");
}

async function dispatch(conn: Connection, request: Request, signal: AbortSignal, deadline: ReturnType<typeof nativeTurnDeadline>) {
  const { id, cwd, prompt, session, files, check, emit } = request;
  const done = Promise.withResolvers<Result | undefined>();
  const preview = harnessPreview((text, phase) => {
    try { signal.throwIfAborted(); check(); emit?.(text, phase); } catch (error) { done.reject(error); }
  });
  const add = (text: unknown) => {
    if (typeof text === "string" && text) deadline.progress();
    preview.add(text);
  };
  const write = (line: string) => {
    try { signal.throwIfAborted(); check(); conn.write(line); } catch (error) { done.reject(error); }
  };
  const cancel = () => done.reject(signal.reason);
  const images = files.filter(f => f.image);
  const staged = id === "codex" && images.length ? await stageImages(cwd, images) : [];
  try {
    if (!conn.alive()) throw failure();
    const rpc = id === "codex" ? codexStream(cwd, prompt, staged, !!session, session?.id, add, conn.mcp?.config, deadline.activity, preview.next) : undefined;
    const token = randomUUID();
    let piOutput: string | undefined;
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    if (deadline.tools) conn.mcp!.enter(deadline.tools, done.reject);
    conn.begin({
      reject: done.reject, unsupported: () => done.resolve(undefined),
      receive(line) {
        if (rpc) return rpc.line(line);
        const event = JSON.parse(line);
        if (event.is_error || event.type === "error" || event.type === "control_request") throw failure();
        if (event.parent_tool_use_id || event.isReplay) return;
        const phase = assistantPhase(id, event);
        if (phase) deadline.activity(phase);
        if (id === "claude" && event.type === "stream_event" && event.event?.type === "message_start"
          || id === "pi" && event.type === "message_start" && event.message?.role === "assistant") preview.next();
        if (id === "claude") {
          if (session && event.session_id && event.session_id !== session.id) throw failure();
          if (event.type === "result") {
            if (event.subtype !== "success") throw failure();
            done.resolve({ output: event.result });
          }
        } else {
          if (event.type === "response" && (event.id !== token || !event.success || event.data?.disposition === "handled"))
            throw failure();
          if (event.type === "agent_end" && !event.willRetry) {
            piOutput = piAnswer(event.messages?.at(-1));
            if (event.willRetry === undefined) done.resolve({ output: piOutput });
          }
          if (event.type === "agent_settled") {
            if (event.aborted || !piOutput) throw failure();
            done.resolve({ output: piOutput });
          }
        }
        add(assistantDelta(id, event));
      },
    });
    if (rpc) {
      void rpc.start(write, !!conn.sessionId).then(() => {
        const answer = rpc.result();
        if (answer?.sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(answer.sessionId)) done.resolve(answer);
        else done.reject(failure());
      });
    } else if (id === "claude") {
      write(claudeMessage(prompt, images));
    } else {
      write(JSON.stringify({ id: token, type: "prompt", message: prompt, images: images.map(file => ({
        type: "image", mimeType: file.mediaType, data: Buffer.from(file.image!).toString("base64"),
      })) }) + "\n");
    }
    const result = await done.promise;
    if (conn.mcp?.busy()) throw failure();
    if (!result) return;
    if (typeof result.output !== "string" || !result.output.trim() || Buffer.byteLength(result.output) > 256 * 1024) throw failure();
    signal.throwIfAborted();
    check();
    if (result.generated?.count && result.sessionId && request.onImage) {
      const images = await result.generated.read(cwd, result.sessionId);
      signal.throwIfAborted();
      check();
      images.forEach(request.onImage);
    }
    preview.end(true);
    if (session && result.sessionId) session.id = result.sessionId;
    return result.output.trim();
  } finally {
    conn.mcp?.leave();
    conn.end();
    signal.removeEventListener("abort", cancel);
    preview.end(false);
    await Promise.all(staged.map(path => rm(path, { force: true })));
  }
}

export class NativeStdioSessions {
  private idle = new Map<string, { conn: Connection; timer: NodeJS.Timeout }>();
  private running = new Set<Connection>();
  private retiring = new Map<string, Promise<void>>();
  private closing = new AbortController();

  private take(key: string) {
    const entry = this.idle.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.idle.delete(key);
    return entry.conn;
  }

  private retire(key: string) {
    const child = this.take(key);
    if (!child) return;
    this.retiring.set(key, child.stop().finally(() => { this.retiring.delete(key); }));
  }

  async dispose() {
    this.closing.abort();
    for (const key of this.idle.keys()) this.take(key);
    await Promise.all([...this.running].map(c => c.stop()));
  }

  // Legacy Codex exec and the single-turn CLIs close stdin after the
  // prompt. Accept the result only after a clean exit and a valid final event.
  async once({ id, cli, args, env, cwd, session, signal, prompt, check, emit, activity }: Request) {
    signal.throwIfAborted();
    this.closing.signal.throwIfAborted();
    const childEnv = id === "codex" ? await codexHome(env, cwd, session) : env;
    signal.throwIfAborted();
    this.closing.signal.throwIfAborted();
    check();
    const conn = launch(cli, args, childEnv, cwd);
    this.running.add(conn);
    const deadline = nativeTurnDeadline(activity);
    const abort = AbortSignal.any([signal, deadline.signal, this.closing.signal]);
    const done = Promise.withResolvers<void>();
    const cancel = () => done.reject(abort.reason);
    const preview = harnessPreview((text, phase) => {
      try { abort.throwIfAborted(); check(); emit?.(text, phase); } catch (error) { done.reject(error); }
    });
    let output = "", returned: string | undefined;
    try {
      abort.addEventListener("abort", cancel, { once: true });
      conn.begin({
        success: done.resolve, reject: done.reject,
        receive(line) {
          const e = JSON.parse(line);
          if (e.is_error || ["error", "session.error", "turn.failed"].includes(e.type)
            || e.type === "result" && ["error", "failed"].includes(e.status) || e.message?.stopReason === "error") throw failure();
          if (e.parent_tool_use_id || e.isReplay) return;
          const phase = assistantPhase(id, e);
          if (phase) deadline.activity(phase);
          const delta = assistantDelta(id, e);
          if (typeof delta === "string" && delta) deadline.progress();
          preview.add(delta);
          if (id === "codex" && e.type === "thread.started") returned = e.thread_id;
          if (id === "cursor" && e.session_id) returned = e.session_id;
          if (id === "opencode" && e.sessionID) returned = e.sessionID;
          if (id === "codex" && delta) output = delta;
          if ((id === "gemini" || id === "opencode") && delta) output += delta;
          if ((id === "claude" || id === "cursor") && e.type === "result" && e.subtype === "success") output = e.result;
          if (id === "copilot" && e.type === "assistant.message" && !e.data?.parentToolCallId) output = e.data?.content;
          if (id === "pi" && e.type === "agent_end") output = piAnswer(e.messages?.at(-1));
        },
      });
      activity?.("working");
      conn.sendOnce(prompt);
      await done.promise;
      if (typeof output !== "string" || !output.trim() || Buffer.byteLength(output) > 256 * 1024) throw failure();
      abort.throwIfAborted();
      check();
      preview.end(true);
      if (session && returned) {
        if (typeof returned !== "string" || !/^[\w-]{1,128}$/.test(returned) || session.id && session.id !== returned) throw failure();
        session.id = returned;
      }
      return output.trim();
    } catch (error) {
      if (deadline.signal.aborted && abort.reason === deadline.signal.reason) throw abort.reason;
      throw error;
    } finally {
      deadline.close();
      preview.end(false);
      abort.removeEventListener("abort", cancel);
      conn.end();
      await conn.stop();
      this.running.delete(conn);
    }
  }

  async run(request: Request) {
    const { cli, id, args, env, cwd, session, signal } = request;
    const key = session?.workspace ?? cwd;
    const file = statSync(cli, { throwIfNoEntry: false });
    if (!file) throw new HarnessFailure("local_harness_unavailable");
    const version = JSON.stringify([cli, file.ino, file.mtimeMs, file.size, id, env, !!request.tools]);
    const deadline = nativeTurnDeadline(request.activity, request.tools);
    const abort = AbortSignal.any([signal, deadline.signal, this.closing.signal]);
    let conn = this.take(key);
    try {
      if (!conn?.alive() || conn.version !== version || !session?.id || conn.sessionId !== session.id) {
        await (conn?.stop() ?? this.retiring.get(key));
        abort.throwIfAborted();
        const command = id === "codex" ? ["app-server", ...args.flatMap((arg, i) => arg === "-c" ? [arg, args[i + 1]] : [])]
          : id === "claude" ? [...args, "--input-format", "stream-json"]
          : args.map(arg => arg === "json" ? "rpc" : arg);
        // An abrupt host exit can leave an empty private workspace. Never
        // adopt a directory, follow a symlink or remove unknown contents.
        if (session?.id) await rmdir(cwd).catch(() => undefined);
        await mkdir(cwd, { mode: 0o700 });
        let mcp: Awaited<ReturnType<typeof harnessMcp>> | undefined;
        try {
          const childEnv = id === "codex" ? await codexHome(env, cwd, session) : env;
          if (request.tools) mcp = await harnessMcp(id, cwd, command, childEnv);
          abort.throwIfAborted();
          request.check();
          conn = launch(cli, command, childEnv, cwd, version, mcp);
        } catch (error) {
          mcp?.close();
          await rm(cwd, { force: true, recursive: true });
          throw error;
        }
        const child = conn;
        this.running.add(child);
        void child.closed.then(() => {
          this.running.delete(child);
          if (this.idle.get(key)?.conn === child) this.take(key);
        });
      }
      const result = await dispatch(conn, request, abort, deadline);
      if (!result) { await conn.stop(); return; }
      abort.throwIfAborted();
      if (!session || !conn.alive()) { await conn.stop(); return result; }
      conn.sessionId = session.id;
      if (this.idle.size >= 3) this.retire(this.idle.keys().next().value!);
      this.idle.set(key, { conn, timer: setTimeout(() => this.retire(key), 120_000).unref() });
      return result;
    } catch (error) {
      await conn?.stop();
      if (deadline.signal.aborted && abort.reason === deadline.signal.reason) throw abort.reason;
      throw error;
    } finally { deadline.close(); }
  }
}
