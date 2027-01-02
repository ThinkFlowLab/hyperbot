import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { NativeGitHub } from "../../../packages/composio/dist/native-github.js";
import { ComposioProvider, readConnectorPolicy } from "../../../packages/composio/dist/gateway.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { publicConnectorAuthConfigId } from "../../../packages/persistence/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { createChatApp } from "../dist/server.js";

const token = "catalog-api-fixture";
const accessKey = "catalog-access-fixture";
const modelCatalog = { async list() { return { defaultModelId: "fixture", models: [{ id: "fixture", acceptsImages: false }] }; } };
const finish = (runId, output) => ({ protocol: 1, runId, output });
const runtime = { async execute({ runId, input }) { return finish(runId, "Completed: " + input); },
  async resume(runId, _continuation, [result]) { return finish(runId, "Tool result: " + result.content); } };

const discovered = [
  { slug: "github", name: "GitHub", noAuth: false, description: "Host code, issues and pull requests",
    categories: [{ id: "developer-tools", name: "Developer Tools" }] },
  { slug: "gmail", name: "Gmail", noAuth: false, description: "Send and read email", categories: ["Email", "Productivity"] },
  { slug: "hackernews", name: "Hacker News", noAuth: true, description: "Public technology stories", categories: ["News"] },
  { slug: "slack", name: "Slack", noAuth: false, description: "Team messaging channels", categories: ["Productivity"] },
];

async function fixture(t, { discovery = true, agent = runtime, native, device } = {}) {
  const store = new Store(":memory:");
  let callback;
  let counter = 0;
  const remote = {
    async link(userId, config, url) {
      const remoteId = "fixture-" + config + "-" + ++counter;
      callback = { remoteId, url, userId };
      return { remoteId, url: "https://example.test/authorize", deviceCode: remote.deviceCode };
    },
    async isActive({ remoteId }, identify) {
      identify?.("alice@example.test");
      return remoteId === callback?.remoteId;
    },
    async loadTool(slug) { return { toolkit: slug.split("_")[0].toLowerCase(), description: slug,
      parameters: { type: "object", properties: { repo: { type: "string" } } } }; },
    async execute(account, slug, input, signal, allowed) {
      assert.equal(account.toolkit, "github");
      assert.equal(slug, "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER");
      assert.deepEqual(input, {});
      assert(allowed());
      return [{ full_name: "example/atlas", private: true }];
    },
    async disableAccount() { if (remote.failDisable) throw new Error("remote unavailable"); },
    failDisable: false,
  };
  let connector;
  if (discovery) {
    connector = new ComposioProvider(store, { ...remote,
      async listToolkits() { return structuredClone(discovered); },
      async resolveToolkitAuth(toolkit) {
        if (toolkit === "hackernews") return publicConnectorAuthConfigId;
        return discovered.some((item) => item.slug === toolkit) ? "ac_" + toolkit : undefined;
      },
      async listToolkitTools(toolkit) {
        return toolkit === "github" ? ["GITHUB_LOOKUP", "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER", "GITHUB_GET_A_REPOSITORY", "GITHUB_GET_AN_ISSUE",
          "GITHUB_CREATE_AN_ISSUE_COMMENT", "GITHUB_DELETE_A_REPOSITORY", "GITHUB_LIST_PULL_REQUESTS_FILES",
          "GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST", "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST"] : [toolkit.toUpperCase() + "_LOOKUP"];
      },
    }, new Map(), new URL("http://127.0.0.1"), undefined, undefined, true, native, device);
  } else {
    connector = new ComposioProvider(store, remote, readConnectorPolicy(JSON.stringify({
      gmail: { authConfigId: "fixture-gmail", tools: { GMAIL_FETCH_EMAILS: "read", GMAIL_LIST_THREADS: "read", GMAIL_SEND_EMAIL: "write" } },
      github: { authConfigId: "fixture-github", tools: { GITHUB_GET_A_REPOSITORY: "read" } },
      google_calendar: { authConfigId: "fixture-calendar", tools: { GOOGLE_CALENDAR_LIST_EVENTS: "read" } },
    })), new URL("http://127.0.0.1"));
  }
  const api = createApi({ store, token, connector, runtime: agent, modelCatalog, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), logger: false });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const sdk = new HyperbotClient(baseUrl, token);
  const applyLink = async () => {
    const url = new URL(new URL(callback.url).search, baseUrl + "/v1/connections/callback");
    url.searchParams.set("status", "success");
    url.searchParams.set("connected_account_id", callback.remoteId);
    const result = await fetch(url);
    assert.equal(result.status, 200);
    await result.body.cancel();
  };
  await sdk.createBot("Atlas", "Help with reports.");
  const app = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => app.close());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  return { sdk, address, applyLink, remote };
}

async function openBrowser(t, viewport) {
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext(viewport ? { viewport } : {});
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, errors };
}

async function signIn(page, address) {
  await page.goto(address);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#workspace").waitFor();
}

const dialog = (page) => page.getByRole("dialog", { name: "Connected apps" });
const openDialog = async (page) => {
  await page.getByRole("button", { name: "Chat settings" }).click();
  await page.getByRole("button", { name: "Connected apps" }).click();
  return dialog(page);
};
const row = (panel, slug) => panel.locator('[data-app="' + slug + '"]');
const shown = (panel) => panel.locator("[data-app-grid] [data-app]:not([hidden])").evaluateAll((rows) => rows.map((item) => item.dataset.app));
const catalogReady = (panel) => panel.locator("[data-app-grid] [data-app]").first().waitFor({ state: "attached" });
const columns = (panel) => panel.locator(".apps-grid").evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length);
const noOverflow = async (panel) => assert.equal(await panel.locator(".sheet-body").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true);
const toggleText = (panel) => panel.locator("[data-show-accounts]").textContent();

test("Connected apps catalog: two-column browse, search, categories, direct OAuth and no-auth Connect, accounts controls", { timeout: 90_000 }, async (t) => {
  const state = await fixture(t);
  const group = await state.sdk.createGroup("Develop");
  const [bot] = await state.sdk.listBots();
  await state.sdk.addGroupMember(group.id, "bot", bot.id);
  const { page, errors } = await openBrowser(t);
  const response = await page.goto(state.address);
  assert.match(response.headers()["content-security-policy"] ?? "", /img-src 'self' blob:/);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#workspace").waitFor();
  const panel = await openDialog(page);
  await catalogReady(panel);

  // Wide browse view without the old select + submit flow.
  assert(await panel.evaluate((node) => node.getBoundingClientRect().width > 700));
  assert.equal(await columns(panel), 2);
  assert.equal(await panel.locator('select[name="toolkit"]').count(), 0);
  assert.equal(await panel.getByRole("button", { name: "Get authorization link" }).count(), 0);
  assert.deepEqual((await shown(panel)).sort(), ["github", "gmail", "hackernews", "slack"]);
  assert.equal(await panel.locator("[data-app] img").count(), 0, "monogram tiles only; no external logos");
  assert.equal(await row(panel, "github").locator(".avatar").textContent(), "G");
  assert.equal(await row(panel, "github").locator(".app-description").textContent(), "Host code, issues and pull requests");
  assert.equal(await row(panel, "github").locator(".app-description").evaluate((node) => getComputedStyle(node).whiteSpace), "nowrap");
  assert.equal(await toggleText(panel), "0 connected ›");
  await noOverflow(panel);

  // Search matches name, slug and description.
  const search = panel.getByLabel("Find an app");
  await search.fill("pull requests");
  assert.deepEqual(await shown(panel), ["github"]);
  await search.fill("hacker_news");
  assert.deepEqual(await shown(panel), ["hackernews"]);
  await search.fill("messaging");
  assert.deepEqual(await shown(panel), ["slack"]);
  await search.fill("");
  assert.equal((await shown(panel)).length, 4);

  // A new query searches all apps, even when the selected category is off screen.
  const pills = panel.locator("[data-app-category]");
  assert.deepEqual(await pills.allTextContents(), ["All", "Developer Tools", "Email", "News", "Productivity"]);
  await panel.locator('[data-app-category="Productivity"]').click();
  assert.equal(await panel.locator('[data-app-category="Productivity"]').getAttribute("aria-pressed"), "true");
  assert.deepEqual((await shown(panel)).sort(), ["gmail", "slack"]);
  await search.fill("email");
  assert.deepEqual(await shown(panel), ["gmail"]);
  await panel.locator('[data-app-category="Email"]').click();
  await search.fill("Slack");
  assert.deepEqual(await shown(panel), ["slack"]);
  assert.equal(await panel.locator('[data-app-category=""]').getAttribute("aria-pressed"), "true");
  await page.route("**/api/connections", route => route.fulfill({ status: 409, json: { error: "connector_auth_config_required" } }));
  await row(panel, "slack").getByRole("button", { name: "Connect Slack" }).click();
  await panel.getByRole("alert").filter({ hasText: /Slack.*no enabled authorization/ }).waitFor();
  await page.unroute("**/api/connections");
  await search.fill("unknown-app");
  assert.equal(await panel.getByRole("alert").count(), 0);
  assert.deepEqual(await shown(panel), []);
  await panel.getByText("No matching apps.", { exact: true }).waitFor();
  await search.fill("");
  await panel.locator('[data-app-category=""]').click();
  assert.equal((await shown(panel)).length, 4);

  // Direct Connect on an OAuth app shows the pending authorization panel.
  let toolRequests = 0;
  page.on("request", (request) => { if (/\/api\/connections\/[^/]+\/tools$/.test(new URL(request.url()).pathname)) toolRequests++; });
  const posted = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/connections") posted.push(request.postDataJSON());
  });
  await row(panel, "github").getByRole("button", { name: "Connect GitHub" }).click();
  await panel.getByRole("link", { name: "Open authorization page" }).waitFor();
  await panel.getByText("Waiting for authorization.", { exact: true }).waitFor();
  assert.deepEqual(posted, [{ toolkit: "github" }]);
  await state.applyLink();
  await panel.getByRole("button", { name: "Refresh after authorizing" }).click();
  await panel.getByText("Authorization complete. Account connected.", { exact: true }).waitFor();
  await panel.getByText(/Ask your Bot to list your repositories/).waitFor();
  assert.equal(await panel.locator("[data-account] details[open]").count(), 0);
  assert.equal(toolRequests, 0);
  assert.equal((await state.sdk.listConnections())[0].automaticTools, true);
  await panel.getByRole("button", { name: "Back to apps" }).click();
  await row(panel, "github").getByRole("button", { name: "Manage GitHub" }).waitFor();
  assert.equal(await row(panel, "github").locator("[data-connect-app]").isEnabled(), true);
  await panel.locator("[data-show-accounts]").filter({ hasText: "1 connected" }).waitFor();

  await row(panel, "github").getByRole("button", { name: "Manage GitHub" }).click();
  await panel.getByText("Manage group access and restrictions").waitFor();
  assert.equal(await panel.locator("[data-account] details[open]").count(), 0);
  await panel.getByRole("button", { name: "Back to apps" }).click();

  // Direct Connect on a no-auth app activates immediately.
  await row(panel, "hackernews").getByRole("button", { name: "Connect Hacker News" }).click();
  await row(panel, "hackernews").getByRole("button", { name: "Manage Hacker News" }).waitFor();
  assert.deepEqual(posted, [{ toolkit: "github" }, { toolkit: "hackernews" }]);
  assert.equal(await panel.getByRole("link", { name: "Open authorization page" }).count(), 0);
  await panel.locator("[data-show-accounts]").filter({ hasText: "2 connected" }).waitFor();
  assert.equal((await state.sdk.listConnections()).filter(({ status }) => status === "active").length, 2);

  // The "App connected." toast sits in flow inside the dialog, clear of its bottom edge,
  // and the earlier finished OAuth banner does not linger beside it.
  const toast = panel.locator("#notice");
  await toast.getByText("App connected.", { exact: true }).waitFor();
  assert.equal(await panel.locator("[data-authorization]").isVisible(), false);
  const [toastBox, dialogBox] = await Promise.all([toast.boundingBox(), panel.boundingBox()]);
  assert.ok(toastBox && dialogBox);
  assert.ok(toastBox.y + toastBox.height <= dialogBox.y + dialogBox.height - 12,
    `toast bottom ${toastBox.y + toastBox.height} must stay clear of dialog bottom ${dialogBox.y + dialogBox.height}`);
  const lastRow = await panel.locator("[data-app-grid] [data-app]:not([hidden])").last().boundingBox();
  assert.ok(lastRow && toastBox.y >= lastRow.y + lastRow.height, "toast does not overlay catalog rows");

  // "N connected ›" opens Connected accounts; Back returns to the catalog.
  await panel.locator("[data-show-accounts]").click();
  await panel.locator("[data-apps-accounts]").waitFor();
  assert.equal(await panel.locator("[data-apps-browse]").isVisible(), false);
  assert.equal(await panel.locator("[data-account]").count(), 2);
  // Switching to Connected accounts clears the transient toast and finished authorization banner.
  assert.equal(await panel.locator("#notice").isVisible(), false);
  assert.equal(await panel.getByText("Authorization complete. Account connected.", { exact: true }).isVisible(), false);
  await panel.locator('[data-toolkit="github"][data-account]').getByText("a***@example.test").waitFor();
  assert.doesNotMatch(await panel.innerText(), /alice@example/);
  const githubAccount = panel.locator("[data-account]").filter({ has: page.getByRole("heading", { name: "GitHub", exact: true }) });

  // Grant Bot tool access fetches /tools only after expanding, then Revoke tool.
  assert.equal(toolRequests, 0);
  await githubAccount.getByText("Manage group access and restrictions").click();
  await githubAccount.getByText("Advanced", { exact: true }).waitFor();
  assert.equal(await githubAccount.getByRole("button", { name: /^Grant / }).count(), 0);
  const scope = githubAccount.getByLabel("Scope");
  await scope.selectOption(group.id);
  const groupRead = githubAccount.getByRole("button", { name: "Allow group reads" });
  await groupRead.click();
  await githubAccount.getByText("3 granted, 0 unchanged.").waitFor();
  const shared = await state.sdk.listConnectionGrants(await githubAccount.getAttribute("data-account"));
  assert.deepEqual(shared.map(g => g.tool).sort(), ["GITHUB_GET_AN_ISSUE", "GITHUB_GET_A_REPOSITORY", "GITHUB_LIST_PULL_REQUESTS_FILES"]);
  assert(shared.every(g => g.effect === "read" && g.groupId === group.id && g.botId === bot.id));
  assert.equal(await githubAccount.getByRole("button", { name: "Revoke tool" }).count(), 0);
  await githubAccount.getByText("Manual permissions (3)").click();
  for (let count = 3; count; count--) {
    const buttons = githubAccount.getByRole("button", { name: "Revoke tool" });
    await buttons.first().click();
    await buttons.nth(count - 1).waitFor({ state: "hidden" });
  }
  await scope.selectOption("");
  assert.equal(await groupRead.count(), 0);
  await githubAccount.getByText("Advanced", { exact: true }).click();
  const read = githubAccount.getByRole("button", { name: /Grant repository and issue reads/ });
  await read.waitFor();
  const accountId = await githubAccount.getAttribute("data-account");
  const actual = async () => (await state.sdk.listConnectionGrants(accountId)).map(g => g.tool).sort();
  assert.deepEqual(await actual(), []);
  const endpoint = "**/api/connections/" + accountId + "/grants";
  await page.route(endpoint, route => {
    const req = route.request();
    if (req.method() === "POST" && req.postDataJSON().tool === "GITHUB_GET_AN_ISSUE") {
      return route.fulfill({ status: 502, json: { error: "connector_schema_unavailable" } });
    }
    return route.continue();
  });
  await read.click();
  await githubAccount.getByText(/Could not finish.*1 granted/).waitFor();
  assert.deepEqual(await actual(), ["GITHUB_GET_A_REPOSITORY"]);
  await githubAccount.getByText(/Optional · get an issue.*Granted · get a repository/s).waitFor();
  await page.unroute(endpoint);
  await read.click();
  await githubAccount.getByText("1 granted, 1 unchanged.", { exact: true }).waitFor();
  assert.deepEqual(await actual(), ["GITHUB_GET_AN_ISSUE", "GITHUB_GET_A_REPOSITORY"]);
  const complete = githubAccount.getByRole("button", { name: "Granted · repository and issue reads" });
  await complete.waitFor();
  assert(await complete.isDisabled());
  await githubAccount.getByRole("button", { name: /Grant issue comments .*top-level issue or PR/ }).click();
  await githubAccount.getByText("1 granted, 0 unchanged.", { exact: true }).waitFor();
  assert.deepEqual(await actual(), ["GITHUB_CREATE_AN_ISSUE_COMMENT", "GITHUB_GET_AN_ISSUE", "GITHUB_GET_A_REPOSITORY"]);
  await githubAccount.getByRole("button", { name: "Grant PR reviews and inline comments" }).click();
  await githubAccount.getByText("3 granted, 0 unchanged.", { exact: true }).waitFor();
  assert.deepEqual(await actual(), ["GITHUB_CREATE_AN_ISSUE_COMMENT", "GITHUB_GET_AN_ISSUE", "GITHUB_GET_A_REPOSITORY",
    "GITHUB_LIST_PULL_REQUESTS_FILES", "GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST",
    "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST"].sort());
  for (let count = 6; count; count--) {
    const buttons = githubAccount.getByRole("button", { name: "Revoke tool" });
    await buttons.first().click();
    await buttons.nth(count - 1).waitFor({ state: "hidden" });
  }
  assert(await read.isEnabled());
  await githubAccount.locator('select[name="tool"]:enabled').waitFor();
  assert.equal(toolRequests, 1);
  const toolSearch = githubAccount.getByLabel("Find a tool");
  await toolSearch.fill("comment review GITHUB");
  await githubAccount.getByText("1 of 9 tools").waitFor();
  assert.equal(await githubAccount.locator("option:checked", { hasText: "Create a review comment" }).count(), 1);
  await toolSearch.press("Enter");
  assert(await githubAccount.locator('select[name="tool"]').evaluate(el => el === document.activeElement));
  await toolSearch.fill("");
  assert.equal(await githubAccount.locator("[data-tool-id]").textContent(), "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST");
  await githubAccount.locator('select[name="tool"]').selectOption("GITHUB_GET_A_REPOSITORY");
  await githubAccount.getByLabel("Fixed arguments", { exact: false }).fill('{"repo":"example"}');
  await read.click();
  await githubAccount.getByText(/Use Advanced to authorize/).waitFor();
  assert.deepEqual(await actual(), []);
  await githubAccount.getByRole("button", { name: "Authorize", exact: true }).click();
  await githubAccount.getByRole("button", { name: "Revoke tool" }).waitFor();
  assert.deepEqual((await state.sdk.listConnectionGrants(accountId))[0].fixedArguments, { repo: "example" });
  await githubAccount.getByText(/Granted · get a repository .restricted./).waitFor();
  await githubAccount.getByLabel("Fixed arguments", { exact: false }).fill("");
  await read.click();
  await complete.waitFor();
  const after = await state.sdk.listConnectionGrants(accountId);
  assert.equal(after.length, 2);
  assert.deepEqual(after.find(g => g.tool === "GITHUB_GET_A_REPOSITORY").fixedArguments, { repo: "example" });
  await githubAccount.getByRole("button", { name: "Revoke tool" }).first().click();
  await githubAccount.getByRole("button", { name: "Revoke tool" }).nth(1).waitFor({ state: "hidden" });
  await githubAccount.getByRole("button", { name: "Revoke tool" }).click();
  await githubAccount.getByRole("button", { name: "Revoke tool" }).waitFor({ state: "hidden" });

  // Disconnect with a failed remote revocation keeps the retry control.
  state.remote.failDisable = true;
  await githubAccount.getByRole("button", { name: "Disconnect account" }).click();
  await panel.getByText("Pending remote revocations", { exact: true }).waitFor();
  await panel.locator("[data-show-accounts]").filter({ hasText: "1 connected" }).waitFor({ state: "attached" });
  state.remote.failDisable = false;
  await panel.getByRole("button", { name: "Retry remote revocation" }).click();
  await panel.getByRole("button", { name: "Retry remote revocation" }).waitFor({ state: "hidden" });
  await panel.getByRole("button", { name: "Back to apps", exact: true }).click();
  await panel.locator("[data-apps-browse]").waitFor();
  await row(panel, "github").getByRole("button", { name: "Connect GitHub" }).waitFor();
  assert.equal(await toggleText(panel), "1 connected ›");
  await panel.getByRole("button", { name: "Close" }).click();

  // Reopening reflects the persisted accounts and Connected state.
  await page.getByRole("button", { name: "Develop", exact: true }).click();
  await page.getByRole("heading", { name: "Develop", level: 1 }).waitFor();
  const again = await openDialog(page);
  await catalogReady(again);
  await again.locator("[data-show-accounts]").filter({ hasText: "1 connected" }).waitFor();
  await row(again, "hackernews").getByRole("button", { name: "Manage Hacker News" }).click();
  await again.getByText("Manage group access and restrictions").click();
  await again.getByText(/No verified read-only actions/).waitFor();
  assert.equal(await again.getByLabel("Scope").inputValue(), group.id);
  assert.equal(await again.getByRole("combobox", { name: "Bot", exact: true }).inputValue(), bot.id);
  assert.equal(await again.getByRole("button", { name: "Allow group reads" }).count(), 0);
  await again.getByLabel("Scope").selectOption("");
  await again.getByText(/All tools follow your restrictions in private chats with your own Bots/).waitFor();
  assert.equal(await again.getByRole("button", { name: "Grant suggested tools" }).count(), 0);
  await again.getByText("Advanced", { exact: true }).click();
  await again.getByRole("button", { name: "Grant suggested tools" }).waitFor();
  assert.equal(posted.length, 2, "Manage never requests a new account");
  assert.deepEqual(errors, []);
});

test("Connected apps catalog: progressive loading, retry, fresh refresh keeps search, and narrow viewport", { timeout: 90_000 }, async (t) => {
  const state = await fixture(t);
  const { page, errors } = await openBrowser(t, { width: 390, height: 844 });
  await page.goto(state.address);

  // Catalog fails on first load while accounts stay usable; retry recovers.
  let failCatalog = true;
  await page.route(/\/api\/connectors(\?.*)?$/, async (route) => {
    if (failCatalog) return route.fulfill({ status: 502, json: { error: "connector_catalog_unavailable" } });
    return route.fulfill({ json: [
      { slug: "keys", name: "Example", authMode: "key", keyUrl: "https://example.test/keys" },
      { slug: "legacy", name: "Legacy", authMode: "key" },
      { slug: "unsafe", name: "Unsafe", authMode: "key", keyUrl: "javascript:alert(1)" },
      { slug: "mail", name: "Mail", authMode: "oauth", authStatus: "needs-client" },
    ] });
  });
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#workspace").waitFor();
  await page.getByRole("button", { name: "Open navigation" }).click();
  let panel = await openDialog(page);
  await panel.getByText("Could not load the app catalog.", { exact: true }).waitFor();
  await panel.locator("[data-show-accounts]").click();
  await panel.getByText("No connected accounts yet.", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Back to apps", exact: true }).click();
  failCatalog = false;
  await panel.getByRole("button", { name: "Retry loading apps" }).click();
  await catalogReady(panel);
  assert.equal(await panel.getByRole("button", { name: "Retry loading apps" }).isVisible(), false);

  const keyLink = panel.getByRole("link", { name: "Get Example API key" });
  assert.equal(await keyLink.getAttribute("href"), "https://example.test/keys");
  assert.equal(await keyLink.getAttribute("target"), "_blank");
  assert.equal(await keyLink.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await panel.locator("[data-app] a").count(), 1);
  assert(await panel.getByRole("button", { name: "Connect Mail" }).isDisabled());
  await panel.getByText(/configure an OAuth client ID/).waitFor();
  // Narrow viewport: single column and no horizontal overflow in browse or accounts.
  assert.equal(await columns(panel), 1);
  await noOverflow(panel);
  await panel.locator("[data-show-accounts]").click();
  await panel.locator("[data-apps-accounts]").waitFor();
  await noOverflow(panel);
  await panel.getByRole("button", { name: "Back to apps", exact: true }).click();
  await panel.getByRole("button", { name: "Close" }).click();
  assert.deepEqual(errors, []);
});

test("Connected apps catalog: slow catalog never blocks accounts and ?fresh=1 keeps the search query", { timeout: 90_000 }, async (t) => {
  const state = await fixture(t);
  const { page, errors } = await openBrowser(t);
  await page.goto(state.address);
  const slow = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  const freshSeen = Promise.withResolvers();
  let catalogCalls = 0;
  await page.route(/\/api\/connectors(\?.*)?$/, async (route) => {
    if (new URL(route.request().url()).searchParams.get("fresh") === "1") {
      freshSeen.resolve();
      await fresh.promise;
      return route.fulfill({ json: [...discovered.map(({ slug, name, description }) => ({ slug, name, description, tools: [], triggers: [], })),
      { slug: "notion", name: "Notion", description: "Docs and databases", tools: [], triggers: [] }] });
    }
    catalogCalls++;
    await slow.promise;
    return route.continue();
  });
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#workspace").waitFor();
  assert.equal(catalogCalls, 0, "starting Chat does not load the app catalog");
  const panel = await openDialog(page);
  await panel.getByText("Loading the app catalog…", { exact: true }).waitFor();
  await panel.locator("[data-show-accounts]").click();
  await panel.getByText("No connected accounts yet.", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Back to apps", exact: true }).click();
  const search = panel.getByLabel("Find an app");
  await search.fill("git");
  slow.resolve();
  await catalogReady(panel);
  assert.deepEqual(await shown(panel), ["github"]);

  await freshSeen.promise;
  await search.fill("git");
  fresh.resolve();
  await row(panel, "notion").waitFor({ state: "attached" });
  assert.equal(await search.inputValue(), "git");
  assert.deepEqual((await shown(panel)).sort(), ["github"]);
  assert.equal(catalogCalls, 1);
  // Fresh data without categories hides the pills instead of leaving stale ones.
  assert.equal(await panel.locator(".apps-categories").isVisible(), false);
  await panel.getByRole("button", { name: "Close" }).click();
  assert.deepEqual(errors, []);
});

test("Connected apps catalog: static policy mode renders slug-only apps without descriptions or categories", { timeout: 90_000 }, async (t) => {
  const state = await fixture(t, { discovery: false });
  const selected = await state.sdk.createBot("Bento", "Review messages.");
  const group = await state.sdk.createGroup("Launch");
  const { page, errors } = await openBrowser(t);
  await signIn(page, state.address);
  const panel = await openDialog(page);
  await catalogReady(panel);
  assert.equal(await columns(panel), 2);
  assert.deepEqual((await shown(panel)).sort(), ["github", "gmail", "google_calendar"]);
  assert.equal(await panel.locator(".app-description").count(), 0);
  assert.equal(await panel.locator(".apps-categories").isVisible(), false);
  assert.equal(await row(panel, "github").locator(".app-name").textContent(), "GitHub");
  assert.equal(await row(panel, "google_calendar").locator(".app-name").textContent(), "google_calendar");
  const search = panel.getByLabel("Find an app");
  await search.fill("google calendar");
  assert.deepEqual(await shown(panel), ["google_calendar"]);
  await search.fill("");
  await panel.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Bento", exact: true }).click();
  await page.getByRole("heading", { name: "Bento", level: 1 }).waitFor();
  await openDialog(page);
  await row(panel, "gmail").getByRole("button", { name: "Connect Gmail" }).click();
  await panel.getByRole("link", { name: "Open authorization page" }).waitFor();
  await state.applyLink();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await panel.getByText("Authorization complete. Account connected.", { exact: true }).waitFor();
  const enable = panel.getByRole("button", { name: "Grant email and thread lookup" });
  await enable.waitFor();
  await panel.getByText(/For a one-time Gmail search/).waitFor();
  await noOverflow(panel);
  const [{ id }] = await state.sdk.listConnections();
  assert.deepEqual(await state.sdk.listConnectionGrants(id), []);
  await enable.click();
  await panel.getByText("2 granted, 0 unchanged.").waitFor();
  const grants = await state.sdk.listConnectionGrants(id);
  assert.deepEqual(grants.map(g => g.tool).sort(), ["GMAIL_FETCH_EMAILS", "GMAIL_LIST_THREADS"]);
  assert(grants.every(g => g.botId === selected.id && g.groupId === null));
  const granted = panel.getByRole("button", { name: "Granted · email and thread lookup" });
  await granted.waitFor();
  assert(await granted.isDisabled());
  const scope = panel.getByRole("combobox", { name: "Scope", exact: true });
  await scope.selectOption(group.id);
  assert.equal(await enable.count(), 0);
  await panel.getByRole("button", { name: "Allow group reads" }).waitFor();
  assert.doesNotMatch(await panel.locator("[data-presets]").innerText(), /send email/);
  await scope.selectOption("");
  assert(await granted.isDisabled());
  const bot = panel.getByRole("combobox", { name: "Bot", exact: true });
  await bot.selectOption({ label: "Atlas" });
  assert(await enable.isEnabled());
  await bot.selectOption(selected.id);
  assert(await granted.isDisabled());
  assert.deepEqual(await state.sdk.listConnectionGrants(id), grants);
  await panel.getByRole("button", { name: "Back to apps" }).click();
  await panel.locator("[data-show-accounts]").filter({ hasText: "1 connected" }).waitFor();
  await row(panel, "gmail").getByRole("button", { name: "Manage Gmail" }).waitFor();
  await noOverflow(panel);
  assert.deepEqual(errors, []);
});

test("Authorization copy, cancellation and redacted retry", async t => {
  const state = await fixture(t, { discovery: false });
  state.remote.deviceCode = "ABCD-1234";
  const { page, errors } = await openBrowser(t);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, state.address);
  const panel = await openDialog(page);
  const connect = row(panel, "github").locator("[data-connect-app]");
  const card = panel.locator("[data-authorization]");
  await connect.click();
  await card.getByText("ABCD-1234").waitFor();
  const link = card.getByRole("link", { name: "Open authorization page" });
  await link.evaluate(node => node.addEventListener("click", event => event.preventDefault(), { once: true }));
  await link.click();
  await card.getByRole("link", { name: "Open again" }).waitFor();
  for (const [label, expected] of [["Copy link", "https://example.test/authorize"], ["Copy code", "ABCD-1234"]]) {
    await card.getByRole("button", { name: label }).click();
    await page.waitForFunction(async value => await navigator.clipboard.readText() === value, expected);
    await card.getByText("Copied").first().waitFor();
  }
  await card.getByRole("button", { name: "Cancel" }).click();
  await card.waitFor({ state: "hidden" });
  state.remote.link = async () => { throw Object.assign(new Error("?client_secret=private"), { status: 429 }); };
  await connect.click();
  await card.getByText(/rate limiting/).waitFor();
  assert.doesNotMatch(await card.innerText(), /private|client_secret|ABCD-1234/);
  assert.deepEqual(errors, []);
});

test("private connector requests need a human and an active connection before resuming", { timeout: 30000 }, async t => {
  const agent = {
    async execute({ runId, tools, input }) {
      assert(tools.some(t => t.name === "request_connector" && t.effect === "user_input"));
      assert(tools.some(t => t.name === "list_connectors" && t.effect === "read"));
      if (input === "你看看我有哪些仓库") {
        const name = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
        assert(tools.some(t => t.name === name && t.effect === "read"));
        return { protocol: 1, runId, continuation: "repos", tools: [
          { callId: "repos", interruptId: "repos", name, parameters: {} }] };
      }
      if (input === "List connected apps") return { protocol: 1, runId, continuation: "list", tools: [
        { callId: "list", interruptId: "list", name: "list_connectors", parameters: { query: "github" } }] };
      return { protocol: 1, runId, continuation: "fixture", tools: [
        { callId: "request", interruptId: "request", name: "request_connector", parameters: { toolkit: "github" } }] };
    },
    async resume(runId, continuation, [result]) {
      if (continuation === "fixture") {
        const [answer, availability] = result.content.split("\n");
        assert.equal(answer, "Connected");
        assert.match(availability, /^Newly available tools: /);
        assert(availability.slice("Newly available tools: ".length).split(", ").includes("GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER"));
        return finish(runId, "Connection result " + answer);
      }
      return finish(runId, "Connection result " + result.content);
    },
  };
  const state = await fixture(t, { agent });
  const { page, errors } = await openBrowser(t);
  await signIn(page, state.address);
  await page.getByRole("textbox", { name: "Message" }).fill("Connect GitHub");
  await page.getByRole("button", { name: "Send" }).click();
  const card = page.getByRole("region", { name: "Connect an app" });
  await card.getByText("github", { exact: true }).waitFor();
  assert.equal(await card.getByRole("link").count(), 0);
  const [action] = await state.sdk.listActions();
  await assert.rejects(state.sdk.resolveAction(action.id, { decision: "answer", text: "Connected" }), { status: 409 });
  await assert.rejects(state.sdk.resolveAction(action.id, { decision: "answer", text: "private token" }), { status: 400 });
  await card.getByRole("button", { name: "Open Connected apps" }).click();
  const panel = dialog(page);
  await catalogReady(panel);
  const search = panel.getByLabel("Find an app");
  assert.equal(await search.inputValue(), "github");
  assert.deepEqual(await shown(panel), ["github"]);
  const resume = panel.getByRole("button", { name: "Continue chat" });
  assert.equal(await resume.count(), 0);
  await search.fill("");
  await row(panel, "hackernews").getByRole("button", { name: /Connect Hacker News/ }).click();
  await panel.getByRole("button", { name: "Manage Hacker News" }).waitFor();
  assert.equal(await resume.count(), 0);
  await row(panel, "github").getByRole("button", { name: "Connect GitHub" }).click();
  await panel.getByRole("link", { name: "Open authorization page" }).waitFor();
  assert.equal(await resume.count(), 0);
  await state.applyLink();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await resume.waitFor();
  await noOverflow(panel);
  assert.equal((await state.sdk.listActions())[0].id, action.id);
  await resume.click();
  await panel.waitFor({ state: "hidden" });
  await page.getByText("Connection result Connected", { exact: true }).waitFor();
  await page.getByRole("textbox", { name: "Message" }).fill("你看看我有哪些仓库");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText(/Connection result .*example\/atlas/).waitFor();
  assert.deepEqual(await state.sdk.listActions(), []);
  await page.getByRole("textbox", { name: "Message" }).fill("List connected apps");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText('Connection result {"items":[{"slug":"github","status":"connected","findTools":"find_github_tools"}],"total":1}', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test("Connected apps links native GitHub alongside OAuth without an authorization redirect", async t => {
  const account = new NativeGitHub("work", { userId: "local-owner", repositories: ["acme/docs"], login: "octo", tokenFile: "/unused" });
  const slug = account.catalog.slug;
  const state = await fixture(t, { native: new Map([[slug, account]]) });
  const { page, errors } = await openBrowser(t);
  await signIn(page, state.address);
  const panel = await openDialog(page);
  await catalogReady(panel);
  await panel.getByLabel("Find an app").fill("github");
  assert.deepEqual((await shown(panel)).sort(), ["github", slug]);
  await row(panel, slug).getByRole("button").click();
  await row(panel, slug).getByRole("button", { name: /Manage/ }).click();
  const section = panel.locator('[data-toolkit="' + slug + '"]');
  await section.getByText(/Read-only access/).waitFor();
  assert.equal((await state.sdk.listConnections())[0].automaticTools, true);
  await section.getByRole("button", { name: "Disconnect account" }).click();
  await panel.getByText(/The GitHub credential remains active/).waitFor();
  assert.equal((await state.sdk.listConnections())[0].status, "revoked");
  assert.deepEqual(errors, []);
});

function githubDevice(grant) {
  return {
    catalog: { slug: "github_native", name: "GitHub CLI", authMode: "oauth", tools: [], triggers: [] },
    authConfigId: "local:github:" + "1".repeat(64), definitions: [], ownedBy: () => true,
    async begin() { return { deviceCode: "TEST-CODE", url: "https://github.com/login/device", result: grant.promise }; },
  };
}

test("GitHub CLI offers a manual link when popups are blocked and ignores late authorization after cancel", async t => {
  const grant = Promise.withResolvers();
  const state = await fixture(t, { device: githubDevice(grant) });
  const { page, errors } = await openBrowser(t);
  await page.addInitScript(() => { window.open = () => null; });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, state.address);
  const panel = await openDialog(page);
  await catalogReady(panel);
  await panel.getByLabel("Find an app").fill("github");
  await panel.getByRole("button", { name: "Connect GitHub CLI", exact: true }).click();
  const card = panel.locator("[data-authorization]");
  await card.getByText("TEST-CODE").waitFor();
  const openGitHub = card.getByRole("link", { name: "Open GitHub" });
  assert.equal(await openGitHub.getAttribute("href"), "https://github.com/login/device");
  assert.equal(await openGitHub.getAttribute("target"), "_blank");
  assert.match(await openGitHub.getAttribute("rel"), /noopener/);
  // The one-time code is the prominent element, with copy, step guidance and a live waiting state.
  const code = card.locator("[data-device-code]");
  assert.equal((await code.innerText()).trim(), "TEST-CODE");
  const codeStyle = await code.evaluate(node => { const s = getComputedStyle(node); return { size: parseFloat(s.fontSize), family: s.fontFamily, select: s.userSelect }; });
  assert.ok(codeStyle.size >= 24, "device code font size " + codeStyle.size);
  assert.match(codeStyle.family, /mono/i);
  assert.equal(codeStyle.select, "all");
  await card.getByText("Copy your one-time code").waitFor();
  await card.getByText("Open GitHub and enter it to authorize").waitFor();
  await card.getByText(/Waiting for GitHub authorization/).waitFor();
  await card.getByRole("button", { name: "Copy code" }).click();
  await card.getByRole("button", { name: "Copied" }).waitFor();
  assert.equal(await card.evaluate(() => navigator.clipboard.readText()), "TEST-CODE");
  await card.getByRole("button", { name: "Cancel" }).click();
  await card.waitFor({ state: "hidden" });
  grant.resolve("sealed");
  assert.deepEqual(await state.sdk.listConnections(), []);
  assert.deepEqual(errors, []);
});

test("GitHub CLI device login activates in the open dialog without manual refresh", async t => {
  const grant = Promise.withResolvers();
  const state = await fixture(t, { device: githubDevice(grant) });
  const { page, errors } = await openBrowser(t, { width: 390, height: 780 });
  await signIn(page, state.address);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const panel = await openDialog(page);
  await catalogReady(panel);
  await panel.getByLabel("Find an app").fill("github");
  await page.context().route("https://github.com/login/device", route => route.fulfill({ contentType: "text/html", body: "GitHub fixture" }));
  const opened = page.context().waitForEvent("page");
  await panel.getByRole("button", { name: "Connect GitHub CLI", exact: true }).click();
  const popup = await opened;
  await popup.waitForURL("https://github.com/login/device", { timeout: 5000 });
  assert.equal(await popup.evaluate(() => window.opener), null);
  await panel.getByText("TEST-CODE").waitFor();
  await panel.getByText(/including private ones/).waitFor();
  assert.equal(await panel.getByRole("link", { name: "Open GitHub" }).getAttribute("href"), "https://github.com/login/device");
  await panel.getByText(/Waiting for GitHub authorization/).waitFor();
  await noOverflow(panel);
  grant.resolve("sealed");
  await panel.getByRole("heading", { name: "GitHub CLI" }).waitFor();
  await panel.getByText(/Ask your Bot to list your repositories/).waitFor();
  await noOverflow(panel);
  assert.deepEqual(errors, []);
});
