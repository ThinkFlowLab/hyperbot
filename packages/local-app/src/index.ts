import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, gzip } from "node:zlib";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { ActionSubmission, ComputerInput, ComputerTakeoverTarget, MemberKind } from "@hyperbot/contracts";
import { maxUploadBytes, svgPreviewPolicy } from "@hyperbot/contracts";
import { HyperbotClient, HyperbotHttpError } from "@hyperbot/sdk";

type LocalAppAccount = { credential: string; accessKey: string };
export interface HostedSessions {
  cookieName: string;
  /** Validate the session and membership, then return a scoped application credential.
   *  Abort the signal when the session expires or the user loses access. */
  resolve(value: string): Promise<{ credential: string; userId: string; signal: AbortSignal } | undefined>;
  signOut(value: string): Promise<void>;
}
export type LocalAppOptions = { baseUrl: string } & (
  ({ applicationOrigin?: string } & (LocalAppAccount | { accounts: readonly LocalAppAccount[] }))
  | { applicationOrigin: string; hosted: HostedSessions }
);
export type LocalApp = FastifyInstance;
export type Id = { Params: { id: string } };
export type WithBody<Body> = Id & { Body: Body };
export type Cursor = Id & { Querystring: { cursor?: string } };
export type Key = { key: string };
export const validKey = (key: unknown): key is string => typeof key === "string" && /^[\x21-\x7e]{1,128}$/.test(key);
export const resourceId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(value);
export const memberKind = (value: unknown): value is MemberKind => value === "user" || value === "bot";

const maxAge = 12 * 60 * 60;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const imports = JSON.stringify({ imports: {
  "katex": "/katex.js",
  "@hyperbot/local-app/view": "/shared/view.js", "@hyperbot/local-app/desktop": "/shared/desktop.js",
  "@hyperbot/local-app/actions": "/shared/actions.js", "@hyperbot/contracts": "/shared/contracts.js",
} });
const importsHash = createHash("sha256").update(imports).digest("base64");

declare module "fastify" {
  interface FastifyRequest {
    localClient: HyperbotClient;
    localSessionSignal: AbortSignal;
  }
}

export function openLocalApp(options: LocalAppOptions, cookie: string) {
  const { baseUrl, applicationOrigin } = options;
  // Default JSON bodies must fit a 64k-char Unicode message (hostExecutionInputLimit) as UTF-8.
  const app = Fastify({ bodyLimit: 1_048_576, forceCloseConnections: true });
  const hosted = "hosted" in options ? options.hosted : undefined;
  const site = applicationOrigin && URL.parse(applicationOrigin);
  if (hosted && (!site || site.protocol !== "https:" || site.origin !== applicationOrigin
    || !/^[a-zA-Z0-9_-]+$/.test(hosted.cookieName))) {
    throw new Error("Hosted sessions require an exact HTTPS application origin and a cookie name");
  }
  const shutdown = new AbortController();
  const accounts = new Map<string, HyperbotClient>();
  for (const { credential, accessKey } of "hosted" in options ? [] : "accounts" in options ? options.accounts : [options]) {
    const key = digest(accessKey);
    if (accounts.has(key)) throw new Error("Each local app account requires a distinct access key");
    accounts.set(key, new HyperbotClient(baseUrl, credential, { origin: applicationOrigin }));
  }
  if (!hosted && !accounts.size) throw new Error("Configure at least one local app account");

  type Session = { client: HyperbotClient; controller: AbortController; timer: ReturnType<typeof setTimeout>; expiresAt: number };
  const sessions = new Map<string, Session>();
  function sessionId(request: FastifyRequest): string | undefined {
    return request.headers.cookie?.split(/;\s*/).find((entry) => entry.startsWith(cookie + "="))?.slice(cookie.length + 1);
  }
  function endSession(id?: string) {
    if (!id) return;
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    session.controller.abort();
  }
  const clearCookie = `${cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  app.decorateRequest("localClient");
  app.decorateRequest("localSessionSignal");
  app.addHook("preClose", async () => {
    shutdown.abort();
    for (const id of sessions.keys()) endSession(id);
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HyperbotHttpError) {
      if (error.status === 401 && request.localClient) {
        if (hosted) return reply.code(401).send({ error: "hosted_session_required" });
        endSession(sessionId(request));
        return reply.header("Set-Cookie", clearCookie).code(401).send({ error: "sign_in_required" });
      }
      return reply.code(error.status).send({ error: error.code, feature: error.feature });
    }
    const status: unknown = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
        return reply.code(status).send({ error: "invalid_json" });
      }
      if (status === 413) return reply.code(status).send({
        error: request.routeOptions.url === "/api/artifacts/uploads" ? "upload_too_large" : "request_too_large",
      });
      if (status === 415) return reply.code(status).send({ error: "unsupported_media_type" });
      return reply.code(status).send({ error: status === 400 ? "invalid_request" : "request_failed" });
    }
    return reply.code(502).send({ error: "hyperbot_unavailable" });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "route_not_found" }));
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer").header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Content-Security-Policy",
        `default-src 'none'; script-src 'self' 'sha256-${importsHash}'; style-src 'self'; img-src 'self' blob:; `
        + "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if (hosted && site) {
      const safe = request.method === "GET" || request.method === "HEAD";
      const checkOrigin = !safe || request.headers.origin !== undefined;
      if (request.headers.host !== site.host || (checkOrigin && request.headers.origin !== site.origin)) {
        return reply.code(403).send({ error: "same_origin_required" });
      }
      const route = request.routeOptions.url;
      if (safe && (route === "/" || /^\/(?:shared\/)?[a-zA-Z0-9._-]+\.(js|css|png)$/.test(route ?? ""))) return;
      if (route === "/api/sign-in" || request.headers["sec-fetch-site"] === "cross-site") {
        return reply.code(403).send({ error: "same_origin_required" });
      }
      const prefix = hosted.cookieName + "=";
      const cookies = request.headers.cookie?.split(/;\s*/).filter(value => value.startsWith(prefix));
      const value = cookies?.length === 1 && cookies[0].slice(prefix.length);
      const session = value && await hosted.resolve(value);
      if (!session || session.signal.aborted) return reply.code(401).send({ error: "hosted_session_required" });
      if (route === "/api/sign-out") {
        await hosted.signOut(value);
        return reply.code(204).send();
      }
      if (!/^hb_[a-zA-Z0-9_-]{43}$/.test(session.credential)) return reply.code(403).send({ error: "human_session_required" });
      const client = new HyperbotClient(baseUrl, session.credential, { origin: site.origin });
      request.localClient = client;
      const user = await client.currentUser();
      if (user.kind === "service" || user.id !== session.userId || session.signal.aborted) {
        return reply.code(403).send({ error: "human_session_required" });
      }
      request.localSessionSignal = AbortSignal.any([shutdown.signal, session.signal]);
      return;
    }
    const expected = `127.0.0.1:${request.raw.socket.localPort}`;
    if (request.headers.host !== expected) return reply.code(403).send({ error: "local_address_required" });
    if (request.method !== "GET" && request.method !== "HEAD" && request.headers.origin !== `http://${expected}`) {
      return reply.code(403).send({ error: "same_origin_required" });
    }
    if (request.url.startsWith("/api/") && request.url !== "/api/sign-in") {
      const id = sessionId(request);
      const session = id && sessions.get(id);
      if (!session || session.expiresAt <= Date.now()) {
        endSession(id);
        return reply.code(401).send({ error: "sign_in_required" });
      }
      request.localClient = session.client;
      request.localSessionSignal = session.controller.signal;
    }
  });
  app.addHook("preHandler", async ({ params }, reply) => {
    if (params && typeof params === "object" && Object.entries(params).some(([key, value]) =>
      key === "kind" ? !memberKind(value) : !resourceId(value))) {
      return reply.code(400).send({ error: "invalid_request" });
    }
  });
  app.post<{ Body: { key?: string } }>("/api/sign-in", async (request, reply) => {
    const key = request.body?.key;
    const client = typeof key === "string" && accounts.get(digest(key));
    if (!client) return reply.code(401).send({ error: "invalid_access_key" });
    if ((await client.currentUser()).kind === "service") {
      return reply.code(403).send({ error: "human_session_required" });
    }
    endSession(sessionId(request));
    const id = randomBytes(32).toString("base64url");
    sessions.set(id, { client, controller: new AbortController(), expiresAt: Date.now() + maxAge * 1000,
      timer: setTimeout(() => endSession(id), maxAge * 1000).unref() });
    return reply.header("Set-Cookie", `${cookie}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`)
      .code(204).send();
  });
  app.post("/api/sign-out", async (request, reply) => {
    endSession(sessionId(request));
    return reply.header("Set-Cookie", clearCookie).code(204).send();
  });
  return { app };
}

type CachedAsset = { etag: string; raw: Buffer; gzipped?: Buffer; br?: Buffer };
const compressibleAsset = /^(?:text\/|application\/(?:javascript|json)|image\/svg\+xml)/i;
const gzipAsync = promisify(gzip);
const unpackBr = promisify(brotliDecompress);
const unpackGzip = promisify(gunzip);

async function variant(directory: URL, name: string, raw: Buffer) {
  let encoded: Buffer;
  try {
    encoded = await readFile(new URL(name, directory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
  // Validate once per source revision. A partial build or a mismatched
  // sidecar must not poison a successful response or its shared ETag.
  try {
    const unpack = name.endsWith(".br") ? unpackBr : unpackGzip;
    const decoded = await unpack(encoded, { maxOutputLength: raw.length });
    return decoded.equals(raw) ? encoded : undefined;
  } catch {
    return undefined;
  }
}

async function encodeAsset(raw: Buffer, type: string, directory?: URL) {
  const digest = createHash("sha256").update(raw).digest("base64url");
  // A weak validator covers every encoding of the same source bytes.
  const etag = `W/"${digest}"`;
  if (!compressibleAsset.test(type) || raw.length <= 512) return { raw, etag };
  // Content keys prevent stale sidecars after an edit or an incremental build.
  const [br, gz] = directory
    ? await Promise.all([variant(directory, digest + ".br", raw), variant(directory, digest + ".gz", raw)])
    : [];
  return { raw, etag, br, gzipped: gz ?? await gzipAsync(raw) };
}

function encoding(header: string, asset: CachedAsset) {
  const weights = new Map<string, number>();
  for (const token of header.split(",")) {
    const match = /^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(token);
    if (match) weights.set(match[1].toLowerCase(), Number(match[2] ?? 1));
  }
  const wildcard = weights.get("*");
  const br = asset.br ? weights.get("br") ?? wildcard ?? 0 : 0;
  const gzip = asset.gzipped ? weights.get("gzip") ?? wildcard ?? 0 : 0;
  const identity = weights.get("identity") ?? (wildcard === 0 ? 0 : undefined);
  if (Math.max(br, gzip) > 0 && Math.max(br, gzip) >= (identity ?? 0)) return br >= gzip ? "br" : "gzip";
  return identity === 0 ? undefined : "identity";
}

function mountCachedAsset(app: FastifyInstance, path: string, file: URL, type: string, directory?: URL,
  transform?: (data: Buffer) => Buffer) {
  let cached: { revision: string; pending: Promise<CachedAsset> } | undefined;
  app.get(path, async (request, reply) => {
    const { mtimeMs, ctimeMs, ino, size } = await stat(file);
    const revision = [mtimeMs, ctimeMs, ino, size].join(":");
    if (cached?.revision !== revision) {
      // Share cold reads across simultaneous requests, including validation.
      const pending = readFile(file).then(raw =>
        encodeAsset(transform ? transform(raw) : raw, type, transform ? undefined : directory));
      cached = { revision, pending };
      pending.catch(() => { if (cached?.pending === pending) cached = undefined; });
    }
    const asset = await cached.pending;
    reply.header("Cache-Control", "no-cache").header("Vary", "Accept-Encoding");
    const selected = encoding(String(request.headers["accept-encoding"] ?? ""), asset);
    if (!selected) return reply.code(406).send();
    reply.header("ETag", asset.etag);
    const ifNoneMatch = request.headers["if-none-match"];
    if (typeof ifNoneMatch === "string" && ifNoneMatch.split(",").some(tag =>
      tag.trim() === "*" || tag.trim().replace(/^W\//, "") === asset.etag.slice(2))) {
      return reply.code(304).send();
    }
    if (selected === "identity") return reply.type(type).send(asset.raw);
    return reply.header("Content-Encoding", selected).type(type).send(selected === "br" ? asset.br : asset.gzipped);
  });
}

export function mountAssets(app: FastifyInstance, assets: Record<string, [URL, string]>, directory?: URL) {
  for (const [path, [file, type]] of Object.entries(assets)) {
    const transform = type.startsWith("text/html")
      ? (data: Buffer) => Buffer.from(data.toString("utf8").replace("<!-- shared-imports -->", `<script type="importmap">${imports}</script>`), "utf8")
      : undefined;
    mountCachedAsset(app, path, file, type, directory, transform);
  }
  const contracts = new URL(import.meta.resolve("@hyperbot/contracts"));
  mountCachedAsset(app, "/shared/contracts.js", contracts, "text/javascript; charset=utf-8", directory);
  for (const name of ["view", "desktop", "actions"]) {
    const file = new URL(`./ui/${name}.js`, import.meta.url);
    mountCachedAsset(app, `/shared/${name}.js`, file, "text/javascript; charset=utf-8", directory);
  }
}

export function mountPrivateConversations(app: FastifyInstance) {
  app.get<Id>("/api/bots/:id/conversations", ({ params, localClient: client }) => client.listConversations(params.id, { includePreview: true }));
  app.post<WithBody<Partial<Key> & { reuseExisting?: boolean }>>("/api/bots/:id/conversations",
    ({ body, params, localClient: client }, reply) => {
      const { key, reuseExisting } = body ?? {};
      if ((key !== undefined && !validKey(key)) || (reuseExisting !== undefined && typeof reuseExisting !== "boolean")) {
        return reply.code(400).send({ error: "invalid_request" });
      }
      return client.createConversation(params.id, key, { reuseExisting });
    });
}

export function mountActions(app: FastifyInstance) {
  type Retry = WithBody<Key & { expectedAttempt?: number }>;
  app.get<Id>("/api/runs/:id", ({ params, localClient }) => localClient.getRun(params.id));
  app.get<Id>("/api/runs/:id/summary", ({ params, localClient }) => localClient.runSummary(params.id));
  app.get<Cursor & { Querystring: { follow?: string } }>("/api/runs/:id/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.events(request.params.id, cursor, signal,
      { follow: request.query.follow === "1" })));
  app.post<WithBody<{ expectedAttempt?: number; onlyIfQueued?: boolean }>>("/api/runs/:id/cancel", ({ params, body, localClient }) =>
    localClient.cancelRun(params.id, body?.expectedAttempt, { onlyIfQueued: body?.onlyIfQueued }));
  app.get<Id & { Querystring: { attempt?: string } }>("/api/runs/:id/steering", ({ params, query, localClient }, reply) => {
    const attempt = query.attempt === undefined ? undefined : /^\d+$/.test(query.attempt) ? Number(query.attempt) : NaN;
    return attempt === undefined || Number.isSafeInteger(attempt)
      ? localClient.runSteering(params.id, attempt) : reply.code(400).send({ error: "invalid_run_attempt" });
  });
  app.post<WithBody<Key & { text: string; expectedAttempt?: number }>>("/api/runs/:id/steering", ({ params, body, localClient }, reply) =>
    validKey(body?.key) && typeof body.text === "string"
      ? localClient.steerRun(params.id, body.text, body.key, body.expectedAttempt) : reply.code(400).send({ error: "invalid_steering" }));
  app.post<Retry>("/api/runs/:id/retry-handoff", ({ params, body, localClient }, reply) =>
    validKey(body?.key) ? localClient.retryHandoff(params.id, body.key, body.expectedAttempt) : reply.code(400).send({ error: "invalid_request" }));
  app.post<Retry>("/api/runs/:id/retry-automation", ({ params, body, localClient }, reply) =>
    validKey(body?.key) ? localClient.retryAutomation(params.id, body.key, body.expectedAttempt) : reply.code(400).send({ error: "invalid_request" }));
  app.get<Id>("/api/runs/:id/expired-approval", ({ params, localClient }) => localClient.expiredApproval(params.id));
  app.post<Id>("/api/runs/:id/request-approval", ({ params, localClient }) => localClient.requestApprovalAgain(params.id));
  app.get<Id>("/api/runs/:id/input-artifacts", ({ params, localClient }) => localClient.listInputArtifacts(params.id));
  app.get<Id>("/api/runs/:id/artifacts", ({ params, localClient }) => localClient.listArtifacts(params.id));
  app.get<Id>("/api/runs/:id/deliveries", ({ params, localClient }) => localClient.listResultDeliveries(params.id));
  app.post<{ Params: { id: string; deliveryId: string } }>("/api/runs/:id/deliveries/:deliveryId/retry",
    ({ params, localClient }) => localClient.retryResultDelivery(params.id, params.deliveryId));
  app.get<{ Querystring: { runId?: string } }>("/api/actions", ({ query, localClient }) => localClient.listActions(query.runId));
  app.get("/api/actions/inbox", ({ localClient }) => localClient.actionInbox());
  app.get<Cursor>("/api/actions/events", (request, reply) =>
    stream(request, reply, (cursor, signal) => request.localClient.actionEvents(cursor, signal)));
  app.post<WithBody<ActionSubmission>>("/api/actions/:id", ({ params, body, localClient }) => localClient.resolveAction(params.id, body));
  app.post<Id>("/api/artifacts/:id/publish", ({ params, localClient }) => localClient.publishArtifact(params.id));
  app.get<Id>("/api/artifacts/:id/preview", ({ params, localClient }) => localClient.previewArtifact(params.id));
  app.get<Id>("/api/artifacts/:id/image", async ({ params, localClient }, reply) => bytes(reply, await localClient.artifactImage(params.id)));
  app.get<Id>("/api/artifacts/:id/download", async ({ params, localClient }, reply) => bytes(reply, await localClient.downloadArtifact(params.id)));
  app.register(async (uploads) => {
    uploads.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    uploads.post<{ Querystring: { groupId?: string }; Body: Buffer }>("/api/artifacts/uploads", { bodyLimit: maxUploadBytes },
      async ({ query, body, headers, localClient }, reply) => {
        const filename = headers["x-hyperbot-file-name"];
        const key = headers["idempotency-key"];
        if (!validKey(key) || typeof filename !== "string" || !Buffer.isBuffer(body)) {
          return reply.code(400).send({ error: "invalid_artifact_upload" });
        }
        let name: string;
        try { name = decodeURIComponent(filename); }
        catch { return reply.code(400).send({ error: "invalid_artifact_upload" }); }
        const file = await localClient.uploadArtifact(name, new Blob([Uint8Array.from(body)]), key, query.groupId);
        return reply.code(201).send(file);
      });
  });
}

export function mountDesktop(app: FastifyInstance) {
  type DesktopQuery = Id & { Querystring: { runId?: string } };
  app.get<DesktopQuery>("/api/bots/:id/computer", ({ params, query, localClient }) => localClient.botComputer(params.id, query.runId));
  app.get<DesktopQuery>("/api/bots/:id/computer/frame", (request, reply) => {
    const lease = request.headers["x-hyperbot-computer-lease"];
    return withDesktopRequest(request.localSessionSignal, reply, async (signal) =>
      bytes(reply, await request.localClient.computerFrame(request.params.id, signal, request.query.runId,
        typeof lease === "string" ? lease : undefined)));
  });
  app.get<DesktopQuery>("/api/bots/:id/computer/stream", (request, reply) => {
    const lease = request.headers["x-hyperbot-computer-lease"];
    return withDesktopRequest(request.localSessionSignal, reply, async (signal) => {
      const upstream = await request.localClient.computerStream(request.params.id, signal, request.query.runId,
        typeof lease === "string" ? lease : undefined);
      if (!upstream.body) return bytes(reply, upstream);
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": upstream.headers.get("content-type") ?? "multipart/x-mixed-replace; boundary=hyperbotframe",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Content-Type-Options": "nosniff",
        "X-Accel-Buffering": "no",
      });
      const reader = upstream.body.getReader();
      try {
        while (!signal.aborted && !reply.raw.destroyed) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) reply.raw.write(value);
        }
      } catch {
        // Stream aborted by client disconnect or upstream close.
      } finally {
        reader.cancel().catch(() => {});
        if (!reply.raw.writableEnded) reply.raw.end();
      }
      return reply;
    });
  });
  app.post<Id>("/api/bots/:id/computer/wake", ({ params, localClient }) => localClient.wakeComputer(params.id));
  app.post<WithBody<{ defer?: boolean }>>("/api/bots/:id/computer/update", ({ params, localClient, body }) =>
    localClient.updateComputer(params.id, { defer: body?.defer }));
  app.post<WithBody<{ confirm: string }>>("/api/bots/:id/computer/erase", ({ params, localClient, body }) =>
    localClient.eraseComputer(params.id, body?.confirm));
  app.post<Id>("/api/bots/:id/computer/sleep", ({ params, localClient }) => localClient.sleepComputer(params.id));
  app.post<WithBody<ComputerTakeoverTarget>>("/api/bots/:id/computer/lease", ({ params, body, localClient }) =>
    localClient.takeOverComputer(params.id, body));
  app.post<WithBody<{ token: string; input: ComputerInput }>>("/api/bots/:id/computer/input", ({ params, body, localClient, localSessionSignal }, reply) =>
    withDesktopRequest(localSessionSignal, reply, async (signal) => {
      try { await localClient.sendComputerInput(params.id, body.token, body.input, signal); }
      catch (error) {
        if (signal.aborted) return reply.code(409).send({ error: "computer_input_cancelled" });
        throw error;
      }
      return reply.code(204).send();
    }));
  app.delete<WithBody<{ token: string }>>("/api/bots/:id/computer/lease", async ({ params, body, localClient }, reply) => {
    await localClient.returnComputer(params.id, body.token);
    return reply.code(204).send();
  });
}

async function withDesktopRequest<T>(session: AbortSignal, reply: FastifyReply, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (reply.raw.destroyed) abort();
  else reply.raw.once("close", abort);
  try { return await operation(AbortSignal.any([controller.signal, session])); }
  finally { reply.raw.off("close", abort); }
}

export async function bytes(reply: FastifyReply, response: Response) {
  const type = response.headers.get("content-type") ?? "application/octet-stream";
  reply.type(type);
  if (type.split(";")[0]?.trim().toLowerCase() === "image/svg+xml") {
    reply.header("Content-Security-Policy", svgPreviewPolicy).header("X-Content-Type-Options", "nosniff");
  }
  const disposition = response.headers.get("content-disposition");
  if (disposition) reply.header("Content-Disposition", disposition);
  return reply.send(Buffer.from(await response.arrayBuffer()));
}

export type EventStreamSource = (cursor: number, signal: AbortSignal) => AsyncGenerator<{ id: number }>;
export type EventStreamResolver = (request: FastifyRequest, channel: string) => EventStreamSource | undefined;

export function resolveActionStream(request: FastifyRequest, channel: string): EventStreamSource | undefined {
  if (channel === "/api/actions/events") {
    return (cursor, signal) => request.localClient.actionEvents(cursor, signal);
  }
  const url = URL.parse(channel, "http://local.invalid");
  if (!url) return undefined;
  const runMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname);
  if (!runMatch) return undefined;
  let id: string;
  try { id = decodeURIComponent(runMatch[1]); } catch { return undefined; }
  if (!resourceId(id)) return undefined;
  const follow = url.searchParams.get("follow") === "1";
  return (cursor, signal) => request.localClient.events(id, cursor, signal, { follow });
}

async function* mergeEventStreams(
  channels: readonly { channel: string; cursor: number; source: EventStreamSource }[],
  signal: AbortSignal,
): AsyncGenerator<string> {
  yield "retry: 900\n\n";
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let remaining = channels.length;
  let fatal = false;
  const local = new AbortController();
  const combined = AbortSignal.any([signal, local.signal]);

  const notify = () => {
    const fn = wake;
    wake = undefined;
    fn?.();
  };
  const push = (frame: string) => {
    queue.push(frame);
    notify();
  };
  const onAbort = () => notify();
  combined.addEventListener("abort", onAbort, { once: true });

  const pumps = channels.map(async ({ channel, cursor, source }) => {
    try {
      for await (const event of source(cursor, combined)) {
        if (combined.aborted) return;
        push(`data: ${JSON.stringify({ channel, event })}\n\n`);
      }
    } catch (error) {
      if (combined.aborted) return;
      if (error instanceof HyperbotHttpError && [401, 403, 404].includes(error.status)) {
        push(`event: channel_unavailable\ndata: ${JSON.stringify({ channel })}\n\n`);
      } else {
        fatal = true;
        local.abort();
      }
    } finally {
      remaining -= 1;
      notify();
    }
  });

  try {
    while (!signal.aborted) {
      while (queue.length > 0) yield queue.shift()!;
      if (fatal || remaining === 0) break;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    local.abort();
    combined.removeEventListener("abort", onAbort);
    await Promise.allSettled(pumps);
  }
}

export function mountEventMultiplexer(app: FastifyInstance, resolve: EventStreamResolver, path = "/api/events/stream") {
  app.get<{ Querystring: { sub?: string | string[] } }>(path, (request, reply) => {
    const raw = request.query.sub;
    const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
    if (!list.length || list.length > 64) return reply.code(400).send({ error: "invalid_request" });
    const dedup = new Map<string, { channel: string; cursor: number; source: EventStreamSource }>();
    for (const entry of list) {
      const split = entry.lastIndexOf("|");
      if (split <= 0) return reply.code(400).send({ error: "invalid_request" });
      const channel = entry.slice(0, split);
      const rawCursor = entry.slice(split + 1);
      const cursor = Number(rawCursor);
      if (!/^\d+$/.test(rawCursor) || !Number.isSafeInteger(cursor)) {
        return reply.code(400).send({ error: "invalid_cursor" });
      }
      const source = resolve(request, channel);
      if (!source) return reply.code(400).send({ error: "invalid_request" });
      const existing = dedup.get(channel);
      if (!existing || cursor < existing.cursor) dedup.set(channel, { channel, cursor, source });
    }
    const controller = new AbortController();
    reply.raw.once("close", () => controller.abort());
    const signal = AbortSignal.any([controller.signal, request.localSessionSignal]);
    return reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no")
      .send(Readable.from(mergeEventStreams([...dedup.values()], signal)));
  });
}

export function stream(request: FastifyRequest<{ Querystring: Cursor["Querystring"] }>, reply: FastifyReply,
                       events: (cursor: number, signal: AbortSignal) => AsyncGenerator<{ id: number }>) {
  const rawCursor = request.headers["last-event-id"] || request.query.cursor || "0";
  const cursor = Number(rawCursor);
  if (typeof rawCursor !== "string" || !/^\d+$/.test(rawCursor) || !Number.isSafeInteger(cursor)) {
    return reply.code(400).send({ error: "invalid_cursor" });
  }
  const controller = new AbortController();
  reply.raw.once("close", () => controller.abort());
  const signal = AbortSignal.any([controller.signal, request.localSessionSignal]);
  async function* frames() {
    yield `retry: 900\n\n`;
    try {
      for await (const event of events(cursor, signal)) {
        if (signal.aborted) return;
        yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
      }
    } catch (error) {
      if (!signal.aborted && error instanceof HyperbotHttpError && [401, 403, 404].includes(error.status)) {
        yield "event: unavailable\ndata: {}\n\n";
      }
    }
  }
  return reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no").send(Readable.from(frames()));
}

async function configuredAccounts(path: string, variable: string): Promise<LocalAppAccount[]> {
  let data: unknown;
  try { data = JSON.parse(await readFile(path, "utf8")); }
  catch { throw new Error(`Could not read the JSON account file from ${variable}`); }
  if (!Array.isArray(data) || !data.length) throw new Error(`${variable} must contain a nonempty account array`);
  return data.map((item: unknown) => {
    const account = item !== null && typeof item === "object" ? item as Partial<LocalAppAccount> : undefined;
    if (typeof account?.credential !== "string" || !account.credential || typeof account.accessKey !== "string" || account.accessKey.length < 24) {
      throw new Error(`Each entry in ${variable} needs a credential and an access key of at least 24 characters`);
    }
    return { credential: account.credential, accessKey: account.accessKey };
  });
}

export async function startLocalApp(name: string, prefix: "HYPERBOT_CHAT" | "HYPERBOT_TASK", defaultPort: number,
                                    createApp: (options: LocalAppOptions) => FastifyInstance) {
  const accountVariable = `${prefix}_ACCOUNTS_FILE`;
  const file = process.env[accountVariable];
  const credential = process.env[`${prefix}_CREDENTIAL`];
  const accessKey = process.env[`${prefix}_ACCESS_KEY`];
  const base = URL.parse(process.env.HYPERBOT_API_URL ?? "http://127.0.0.1:8701");
  if (!base) throw new Error("HYPERBOT_API_URL must be a valid Hyperbot API URL");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (base.username || base.password) throw new Error("HYPERBOT_API_URL must not contain credentials");
  if (!(base.protocol === "https:" || (loopback && base.protocol === "http:"))) {
    throw new Error("Use HTTPS for a remote Hyperbot API");
  }
  let accounts: LocalAppAccount[];
  if (file) accounts = await configuredAccounts(file, accountVariable);
  else {
    if (!credential || !accessKey || accessKey.length < 24) {
      throw new Error(`Set ${accountVariable} or configure ${prefix}_CREDENTIAL and a 24-character ${prefix}_ACCESS_KEY`);
    }
    accounts = [{ credential, accessKey }];
  }
  const app = createApp({ baseUrl: base.href, accounts, applicationOrigin: process.env[`${prefix}_ORIGIN`] || undefined });
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env[`${prefix}_PORT`] ?? defaultPort) });
  console.log(`${name} listening at ${address}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { void app.close(); });
}
