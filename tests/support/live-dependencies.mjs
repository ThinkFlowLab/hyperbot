import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const githubTrigger = "GITHUB_COMMIT_EVENT";
const commitSha = /^[0-9a-f]{40}$/i;
const acceptanceFile = "hyperbot-acceptance-event.txt";
const deepSeekConfiguration = ["DEEPSEEK_API_KEY"];
const composioConfiguration = ["HYPERBOT_COMPOSIO_API_KEY", "HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID",
  "HYPERBOT_COMPOSIO_LIVE_USER_ID", "HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID", "HYPERBOT_COMPOSIO_LIVE_REPO"];
const liveConfiguration = new Map([
  ["deepseek", deepSeekConfiguration],
  ["composio", composioConfiguration],
  ["live-group", [...deepSeekConfiguration, ...composioConfiguration,
    "HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID", "HYPERBOT_GITHUB_ACCEPTANCE_TOKEN"]],
]);

function discoverGithub(env) {
  const pinned = env.HYPERBOT_COMPOSIO_RESOLVE_PINNED === "true" && env.HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID?.trim();
  return (env.HYPERBOT_COMPOSIO_DISCOVER_GITHUB === "true" || Boolean(pinned))
    && !env.HYPERBOT_COMPOSIO_LIVE_USER_ID?.trim()
    && !env.HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID?.trim();
}

export function missingLiveConfiguration(scenario, env = process.env) {
  const required = scenario === "composio" && discoverGithub(env)
    ? ["HYPERBOT_COMPOSIO_API_KEY"] : liveConfiguration.get(scenario);
  assert.ok(required, "Unknown live acceptance scenario");
  return required.filter(name => !env[name]?.trim() && !(name === "DEEPSEEK_API_KEY" && env.LLMBOTS_API_KEY?.trim()));
}

function composioClient(apiKey) {
  const requireComposio = createRequire(new URL("../../packages/composio/package.json", import.meta.url));
  const { Composio } = requireComposio("@composio/core");
  return new Composio({ apiKey });
}

function composioTriggers(apiKey) {
  return composioClient(apiKey).triggers;
}

async function githubAccounts(apiKey, pin) {
  // The higher-level SDK drops the user_id needed for the owner check.
  const accounts = composioClient(apiKey).getClient().connectedAccounts;
  const options = { signal: AbortSignal.timeout(12_000), maxRetries: 0 };
  if (pin) return { items: [await accounts.retrieve(pin, options)] };
  return accounts.list({ toolkit_slugs: ["github"], statuses: ["ACTIVE"], limit: 2 }, options);
}

export async function composioReadSettings(env = process.env, lookup = githubAccounts, report = () => {}) {
  if (!discoverGithub(env)) return composioSettings(env);
  const key = env.HYPERBOT_COMPOSIO_API_KEY?.trim();
  if (!key) return;
  const pin = env.HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID?.trim();
  if (pin && !/^ca_[a-zA-Z0-9_-]{1,125}$/.test(pin)) {
    report("Expected a Composio connected account ID starting with ca_.");
    return;
  }
  const page = await lookup(key, pin);
  if (page.items.length !== 1 || page.next_cursor || page.total_pages > 1 || page.total_items > 1) {
    report(page.items.length ? "Ambiguous GitHub connection. Set HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID." : "No active GitHub connection in this project.");
    return;
  }
  const [account] = page.items;
  if (pin && account.id !== pin) return;
  if (account.toolkit?.slug !== "github" || account.status !== "ACTIVE" || account.is_disabled !== false
    || account.auth_config?.is_disabled !== false || account.experimental?.account_type === "SHARED") {
    report("Expected an enabled private GitHub account and authorization configuration.");
    return;
  }
  if (![account.id, account.user_id, account.auth_config.id].every(id =>
    typeof id === "string" && id.length > 0 && id === id.trim())) return;
  return composioSettings({
    HYPERBOT_COMPOSIO_API_KEY: key,
    HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID: account.id,
    HYPERBOT_COMPOSIO_LIVE_USER_ID: account.user_id,
    HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID: account.auth_config.id,
    HYPERBOT_COMPOSIO_LIVE_REPO: env.HYPERBOT_COMPOSIO_LIVE_REPO?.trim() || "octocat/Hello-World",
  });
}

export function realtimeSubscription(triggers) {
  return {
    async subscribe(callback, filters, onError, signal) {
      await triggers.subscribe(callback, filters, onError);
      signal.throwIfAborted();
      // Composio 0.32.0 returns after binding handlers, before Pusher confirms the subscription.
      const channel = triggers.pusherService?.connection?.channel;
      assert.ok(typeof channel?.subscribed === "boolean" && typeof channel.bind === "function"
        && typeof channel.unbind === "function", "The pinned Composio SDK did not expose its realtime channel");
      if (channel.subscribed) return;

      const { promise, resolve, reject } = Promise.withResolvers();
      const event = "pusher:subscription_succeeded";
      const abort = () => reject(signal.reason);
      channel.bind(event, resolve);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await promise;
      } finally {
        channel.unbind(event, resolve);
        signal.removeEventListener("abort", abort);
      }
    },
    unsubscribe: () => triggers.unsubscribe(),
  };
}

const gatewayBase = "https://api-4-agent-ci-infra.llmbots.co/v1";

export function deepSeekSettings(env = process.env) {
  const model = env.DEEPSEEK_MODEL?.trim() || "deepseek-flash";
  const gateway = env.LLMBOTS_API_KEY?.trim();
  if (gateway) return { model, key: gateway, url: new URL(gatewayBase), endpointType: "llmbots" };
  const key = env.DEEPSEEK_API_KEY?.trim();
  assert.ok(key, "Set DEEPSEEK_API_KEY for the official DeepSeek API");
  return { model, key, url: new URL("https://api.deepseek.com"), endpointType: "deepseek-official" };
}

export function composioSettings(env = process.env) {
  const apiKey = env.HYPERBOT_COMPOSIO_API_KEY?.trim();
  const remoteId = env.HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID?.trim();
  const userId = env.HYPERBOT_COMPOSIO_LIVE_USER_ID?.trim();
  const authConfigId = env.HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID?.trim();
  const repo = env.HYPERBOT_COMPOSIO_LIVE_REPO?.trim().match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/);
  assert.ok(apiKey && remoteId && userId && authConfigId && repo && ![".", ".."].includes(repo[2]),
    "Configure the Composio live test account and repository");
  return { apiKey, remoteId, userId, authConfigId, repository: { owner: repo[1], repo: repo[2] } };
}

export function githubAcceptanceToken(repository, env = process.env) {
  const token = env.HYPERBOT_GITHUB_ACCEPTANCE_TOKEN?.trim();
  assert.ok(token, "Set HYPERBOT_GITHUB_ACCEPTANCE_TOKEN for the dedicated GitHub test repository");
  assert.notEqual(`${repository.owner}/${repository.repo}`.toLowerCase(), env.GITHUB_REPOSITORY?.toLowerCase(),
    "The GitHub acceptance repository must be separate from the CI repository");
  return token;
}

export async function activeGithubTrigger({ apiKey, remoteId, authConfigId, repository }, id, triggers) {
  assert.ok(/^ti_[\w-]{1,128}$/.test(id ?? ""), "Set HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID to the active test trigger");
  triggers ??= composioTriggers(apiKey);
  let result;
  try {
    result = await triggers.listActive({
      triggerIds: [id], connectedAccountIds: [remoteId], authConfigIds: [authConfigId],
      triggerNames: [githubTrigger],
    }, { signal: AbortSignal.timeout(15_000), maxRetries: 0 });
  } catch {
    throw new Error("Could not verify the active Composio test trigger");
  }
  const instance = result.items.find((entry) => entry.id === id && entry.connectedAccountId === remoteId
    && entry.triggerName === githubTrigger && !entry.disabledAt);
  assert.ok(instance && ["owner", "repo"].every((key) => typeof instance.triggerConfig[key] === "string"
    && instance.triggerConfig[key].toLowerCase() === repository[key].toLowerCase()),
  "The Composio trigger must be enabled for the configured account and test repository");
  return instance.id;
}

export async function verifyLiveGroupSetup(env = process.env, { triggers, request = fetch } = {}) {
  const missing = missingLiveConfiguration("live-group", env);
  assert.ok(!missing.length, `Missing live group configuration: ${missing.join(", ")}`);
  deepSeekSettings(env);
  const connection = composioSettings(env);
  const token = githubAcceptanceToken(connection.repository, env);
  await activeGithubTrigger(connection, env.HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID.trim(), triggers);

  const { owner, repo } = connection.repository;
  const url = new URL(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, "https://api.github.com");
  let response;
  try {
    response = await request(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2026-03-10" } });
  } catch {
    throw new Error("Could not read the configured GitHub test repository");
  }
  if (!response.ok) await response.body?.cancel();
  assert.ok(response.ok, `GitHub test repository check failed with HTTP ${response.status}`);
  const metadata = await response.json().catch(() => undefined);
  assert.ok(typeof metadata?.full_name === "string" && metadata.full_name.toLowerCase() === `${owner}/${repo}`.toLowerCase()
    && !metadata.archived && !metadata.disabled && typeof metadata.default_branch === "string" && metadata.default_branch.length,
  "GitHub test repository must be accessible, enabled, and have a default branch");
  assert.notEqual(metadata.permissions?.push, false, "The GitHub test repository does not grant this identity push access");
}

async function pushAcceptanceCommit(repository, token, marker, request, signal) {
  const url = new URL(`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/contents/${acceptanceFile}`,
    "https://api.github.com");
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}`,
    "x-github-api-version": "2026-03-10", "content-type": "application/json" };
  const send = async (method, body) => {
    try {
      return await request(url, { method, body, headers, redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    } catch {
      throw new Error(`GitHub acceptance fixture ${method} failed`);
    }
  };
  const current = await send("GET");
  let sha;
  if (current.ok) {
    const file = await current.json().catch(() => undefined);
    assert.ok(file?.type === "file" && typeof file.sha === "string" && commitSha.test(file.sha),
      "GitHub acceptance fixture must be a regular file");
    sha = file.sha;
  } else {
    await current.body?.cancel();
    assert.equal(current.status, 404, "Could not read the GitHub acceptance fixture");
  }
  const written = await send("PUT", JSON.stringify({
    message: marker, content: Buffer.from(marker + "\n").toString("base64"), ...(sha ? { sha } : {}),
  }));
  if (!written.ok) await written.body?.cancel();
  assert.ok(written.ok, `GitHub acceptance commit failed with HTTP ${written.status}`);
  const result = await written.json().catch(() => undefined);
  assert.ok(typeof result?.commit?.sha === "string" && commitSha.test(result.commit.sha),
    "GitHub did not return the acceptance commit SHA");
  return result.commit.sha.toLowerCase();
}

export async function receiveGithubCommit(connection, triggerId, token, {
  signal = AbortSignal.timeout(240_000), triggers = realtimeSubscription(composioTriggers(connection.apiKey)), request = fetch,
} = {}) {
  const marker = `hyperbot acceptance ${randomUUID()}`;
  const closing = new AbortController();
  const match = Promise.withResolvers();
  const failed = Promise.withResolvers();
  // Subscription errors and the timeout can arrive while GitHub is serving the commit.
  void failed.promise.catch(() => {});
  let subscribed = false;
  const abort = () => failed.reject(new Error(subscribed ? "Timed out waiting for the GitHub commit from Composio"
    : "Timed out waiting for the Composio realtime subscription"));
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const wait = (operation) => Promise.race([failed.promise, operation]);
  const filters = { triggerId, triggerSlug: [githubTrigger], connectedAccountId: connection.remoteId,
    authConfigId: connection.authConfigId, userId: connection.userId };
  const operationSignal = AbortSignal.any([signal, closing.signal]);
  try {
    signal.throwIfAborted();
    await wait(triggers.subscribe((event) => {
      const account = event?.metadata?.connectedAccount;
      if (event?.metadata?.id !== triggerId || event.triggerSlug !== githubTrigger
        || event.userId !== connection.userId || account?.userId !== connection.userId
        || account?.id !== connection.remoteId || account?.authConfigId !== connection.authConfigId || account.status !== "ACTIVE") return;
      for (const data of [event.payload, event.originalPayload]) {
        const sha = [data?.commit_sha, data?.id, data?.sha].find((value) => typeof value === "string" && commitSha.test(value));
        if (data?.message === marker && sha) {
          match.resolve({ message: data.message, sha: sha.toLowerCase() });
          return;
        }
      }
    }, filters, () => failed.reject(new Error("Composio rejected the realtime trigger subscription")), operationSignal)
      .catch((cause) => { throw new Error("Could not open the Composio realtime trigger subscription", { cause }); }));
    subscribed = true;
    const sha = await wait(pushAcceptanceCommit(connection.repository, token, marker, request, operationSignal));
    const observed = await wait(match.promise);
    assert.equal(observed.sha, sha, "The Composio event did not identify the GitHub acceptance commit");
    const eventId = `github-commit-${sha}`;
    return {
      id: eventId, type: "composio.trigger.message", timestamp: new Date().toISOString(),
      data: { message: observed.message, commit_sha: observed.sha },
      metadata: { log_id: eventId, trigger_slug: githubTrigger, trigger_id: triggerId, connected_account_id: connection.remoteId,
        auth_config_id: connection.authConfigId, user_id: connection.userId },
    };
  } finally {
    closing.abort();
    signal.removeEventListener("abort", abort);
    await triggers.unsubscribe().catch(() => {});
  }
}

export async function forwardDeepSeek({ model, key, url }, request, response, raw, body) {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions" || body.model !== model) {
    response.writeHead(400).end();
    return false;
  }
  const disconnected = new AbortController();
  response.once("close", () => { if (!response.writableFinished) disconnected.abort(); });
  const completions = new URL(`${url.pathname.replace(/\/$/, "")}/chat/completions`, url);
  try {
    const upstream = await fetch(completions, {
      method: "POST", redirect: "error", body: raw, headers: {
        "content-type": "application/json", authorization: `Bearer ${key}`,
      },
      signal: AbortSignal.any([disconnected.signal, AbortSignal.timeout(90_000)]),
    });
    if (!upstream.ok) {
      // Preserve provider backpressure and stricter per-experiment limits.
      for (const header of ["retry-after", "retry-after-ms", "x-should-retry"]) {
        const value = upstream.headers.get(header);
        if (value !== null && !response.hasHeader(header)) response.setHeader(header, value);
      }
    }
    response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
    else response.end();
    return upstream.ok;
  } catch {
    if (response.headersSent) response.destroy();
    else if (!response.destroyed) response.writeHead(502).end();
    return false;
  }
}

export function gaiaSettings(env = process.env) {
  const searchKey = env.DEEPSEEK_API_KEY?.trim();
  assert(searchKey, "The real web search provider requires DEEPSEEK_API_KEY");
  const name = env.HYPERBOT_GAIA_MODEL?.trim() || "deepseek-flash";
  const explicit = env.HYPERBOT_GAIA_MODEL_URL?.trim();
  const url = explicit ? new URL(explicit) : deepSeekSettings(env).url;
  const gateway = url.href === gatewayBase || url.href === gatewayBase + "/";
  assert(gateway || ["https://api.deepseek.com/", "https://api.deepseek.com/v1", "https://api.deepseek.com/v1/"].includes(url.href),
    "Unsupported GAIA inference endpoint");
  const key = gateway ? env.LLMBOTS_API_KEY?.trim() : env.HYPERBOT_GAIA_MODEL_KEY?.trim() || searchKey;
  assert(key, "Set LLMBOTS_API_KEY for LLMBots inference");
  return { model: { name, url, key }, searchKey };
}
