import { execFile, spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ConnectorToolkit } from "@hyperbot/contracts";
import type { AccountRecord } from "@hyperbot/persistence/connections";
import type { RuntimeStore } from "@hyperbot/persistence/ports";
import { githubDefinitions, githubOperation, type GitHubCall } from "./github-operations.js";
import { Failure, request } from "./native-github.js";

const url = "https://github.com/login/device";
const failure = () => Error("GitHub sign-in unavailable");

async function deviceRequest(path: string, fields: Record<string, string>, signal: AbortSignal) {
  const res = await fetch("https://github.com/login/" + path, {
    method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: { Accept: "application/json" }, body: new URLSearchParams(fields),
  });
  if (!res.ok) throw failure();
  return res.json();
}

async function oauth(client_id: string, signal: AbortSignal) {
  const device = await deviceRequest("device/code", { client_id, scope: "repo read:org" }, signal);
  if (!/^[\w-]{4,24}$/.test(device?.user_code ?? "") || !device.device_code) throw failure();
  async function poll() {
    let interval = Math.max(5, Number(device.interval) || 5);
    while (!signal.aborted) {
      await delay(interval * 1000, undefined, { signal });
      const reply = await deviceRequest("oauth/access_token", { client_id, device_code: device.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code" }, signal);
      if (reply.access_token) return reply.access_token as string;
      if (reply.error === "slow_down") interval += 5;
      else if (reply.error !== "authorization_pending") throw failure();
    }
    throw failure();
  }
  return { deviceCode: device.user_code as string, token: poll() };
}

function isolated(home: string) {
  // gh needs the API host's HTTPS route and trust roots for both device login and API calls.
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, GH_CONFIG_DIR: home, GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", LANG: "C", SystemRoot: process.env.SystemRoot };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return { cwd: home, env };
}

// Keep the CLI session inside gh. Only fixed GitHub API calls are allowed, with no shell or file arguments.
async function cliApi(command: string, session: string, signal: AbortSignal, allowed: () => boolean,
                      path: string, rotate: (next: string) => void, body?: object, method?: string) {
  const home = await mkdtemp(join(tmpdir(), "hyperbot-gh-"));
  try {
    await writeFile(join(home, "hosts.yml"), session, { mode: 0o600, flag: "wx" });
    if (!allowed()) throw Error("GitHub access revoked");
    signal.throwIfAborted();
    const args = ["api", "--hostname", "github.com", "--method", method ?? (body ? "POST" : "GET"),
      ...(body ? ["--input", "-"] : []), path];
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(command, args, { ...isolated(home), signal, maxBuffer: 2500000 }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const status = Number(/\(HTTP (4\d\d)\)/.exec(stderr)?.[1]);
        if ((status === 403 || status === 429) && /rate limit/i.test(stderr)) {
          return reject(new Failure("GitHub rate limit. Retry later.", status));
        }
        if (status === 404) return reject(new Failure("Repository or resource missing or hidden. Check access and organization policies.", status));
        if (status) return reject(new Failure("GitHub denied the request. Check permissions, SSO and branch protection.", status));
        reject(Error("GitHub CLI failed"));
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(body ? JSON.stringify(body) : undefined);
    }).finally(async () => {
      // gh can rotate single-use refresh tokens even when the requested resource returns 403/404.
      const current = await readFile(join(home, "hosts.yml"), "utf8");
      if (current === session) return;
      const refreshable = /^\s*refreshable_oauth_token:/m;
      const lostSession = refreshable.test(session) && (!refreshable.test(current)
        || !/^\s*access_token:\s*\S+/m.test(current) || !/^\s*refresh_token:\s*\S+/m.test(current));
      if (!current.trim() || current.length > 65536 || lostSession) {
        throw new Failure("GitHub CLI session expired. Reconnect GitHub CLI and check the result before retrying.", 401);
      }
      rotate(current);
    });
    return JSON.parse(output);
  } finally { await rm(home, { recursive: true, force: true }); }
}

// Never import the machine's active gh profile or forward GH_TOKEN to the CLI.
async function cliLogin(command: string, signal: AbortSignal) {
  const home = await mkdtemp(join(tmpdir(), "hyperbot-gh-"));
  const code = Promise.withResolvers<string>();
  const token = (async () => {
    try {
      const child = spawn(command, ["auth", "login", "--hostname", "github.com", "--web",
        "--git-protocol", "https", "--insecure-storage"], {
        ...isolated(home), signal, stdio: ["ignore", "ignore", "pipe"],
      });
      await new Promise<void>((resolve, reject) => {
        let tail = "";
        child.stderr.setEncoding("utf8").on("data", chunk => {
          tail = (tail + chunk).slice(-4096);
          const found = /one-time code[^\n]*?(?::\s*|\()([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(tail);
          if (found) code.resolve(found[1]);
        });
        child.once("error", () => reject(failure()));
        child.once("close", exit => exit === 0 ? resolve() : reject(failure()));
      });
      const config = await readFile(join(home, "hosts.yml"), "utf8");
      if (!config.trim() || config.length > 65536) throw failure();
      return config;
    } finally { await rm(home, { recursive: true, force: true }); }
  })();
  token.then(() => code.reject(failure()), code.reject);
  const timer = setTimeout(() => code.reject(failure()), 20000);
  try { return { deviceCode: await code.promise, token }; }
  finally { clearTimeout(timer); }
}

function loadKey(path: string) {
  try { writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw failure(); }
  const key = readFileSync(path);
  if (key.length !== 32) throw failure();
  return key;
}

export class GitHubDevice {
  readonly definitions = githubDefinitions;
  readonly catalog: ConnectorToolkit = {
    slug: "github_native", name: "GitHub CLI", categories: ["Developer tools"], authMode: "oauth",
    description: "Sign in with GitHub to list repositories, read files, file issues, comment, commit changes and manage pull requests.",
    tools: githubDefinitions.map(d => d.name), triggers: [],
  };
  readonly authConfigId: string;
  private readonly key: Buffer;
  constructor(private store: RuntimeStore, keyPath: string, private clientId?: string, private cli = "gh") {
    this.key = loadKey(keyPath);
    this.authConfigId = "local:github:" + createHash("sha256").update(this.key).update(clientId ? "oauth:" + clientId : "gh").digest("hex");
  }

  ownedBy(userId?: string) { return !!userId; }

  private seal(userId: string, remoteId: string, session: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([userId, remoteId])));
    return Buffer.concat([iv, cipher.update(session, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }

  private api(session: string, signal: AbortSignal, allowed: () => boolean, rotate: (next: string) => void): GitHubCall {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    return this.clientId
      ? (path, body, method) => request(path, session, timeout, allowed, body, method)
      : (path, body, method) => cliApi(this.cli, session, timeout, allowed, path, next => {
        rotate(next);
        session = next;
      }, body, method);
  }

  async begin(userId: string, remoteId: string, signal: AbortSignal, identify?: (login: string) => void) {
    const { deviceCode, token } = await (this.clientId ? oauth(this.clientId, signal) : cliLogin(this.cli, signal));
    const result = token.then(async value => {
      if (!value || (this.clientId && /\s/.test(value))) throw failure();
      const user = await this.api(value, signal, () => true, next => { value = next; })("/user");
      if (!user?.login) throw failure();
      identify?.("@" + user.login);
      return this.seal(userId, remoteId, value);
    });
    return { url, deviceCode, result };
  }

  private readonly pending = new Map<string, Promise<void>>();

  async execute(account: AccountRecord, tool: string, input: Record<string, unknown>, signal: AbortSignal, allowed: () => boolean) {
    const run = () => this.executeCurrent(account, tool, input, signal, allowed);
    if (this.clientId) return run();
    // Read the sealed session only after the previous invocation for this connection has saved any renewal.
    const result = (this.pending.get(account.id) ?? Promise.resolve()).then(run);
    const idle = result.then(() => {}, () => {});
    this.pending.set(account.id, idle);
    try { return await result; }
    finally { if (this.pending.get(account.id) === idle) this.pending.delete(account.id); }
  }

  private async executeCurrent(account: AccountRecord, tool: string, input: Record<string, unknown>, signal: AbortSignal, allowed: () => boolean) {
    signal.throwIfAborted();
    const sealed = this.store.connections.credential(account.id);
    if (!sealed || account.authConfigId !== this.authConfigId || account.toolkit !== this.catalog.slug || !allowed()) throw failure();
    const data = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify([account.userId, account.remoteId])));
    decipher.setAuthTag(data.subarray(-16));
    const session = Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString("utf8");
    let previous = sealed;
    const call = this.api(session, signal, allowed, next => {
      const updated = this.seal(account.userId, account.remoteId, next);
      if (!this.store.connections.rotateCredential(account.id, previous, updated)) throw failure();
      previous = updated;
    });
    const text = await githubOperation(tool, input, call, signal);
    if (!allowed()) throw Error("GitHub access revoked");
    return text.replaceAll(session, "[redacted]").replace(/gh[opsur]_[A-Za-z0-9_]+/g, "[redacted]");
  }
}
