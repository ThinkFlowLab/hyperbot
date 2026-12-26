import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { launchStack, testDirectory } from "../../../tests/support/process.mjs";
import { createChatApp } from "../dist/server.js";

const applicationOrigin = "https://chat.example.test";
const host = new URL(applicationOrigin).host;

test("hosted Chat rejects ambiguous origins and cookie names at startup", () => {
  for (const [site, cookieName] of [["http://chat.example.test", "sid"], [applicationOrigin + "/other", "sid"],
    [applicationOrigin, "bad=name"]]) {
    assert.throws(() => createChatApp({ applicationOrigin: site, baseUrl: "http://127.0.0.1",
      hosted: { cookieName } }), /exact HTTPS/);
  }
});

test("hosted Chat binds connector access and project setup to separate verified users", { timeout: 90000 }, async t => {
  const dir = await testDirectory(t, "hosted-chat-");
  const { client: admin, server } = await launchStack(t, {
    database: ":memory:", profile: "application", model: { name: "fixture", url: "http://127.0.0.1:1/v1", key: "fixture" },
    env: { server: { HYPERBOT_GITHUB_KEY_FILE: dir + "/github.key" } },
  });
  const app = await admin.createApplication("Hosted", ["bots", "groups", "connections"], { allowedOrigins: [applicationOrigin] });
  const sessions = new Map();
  for (const name of ["owner", "member", "service"]) {
    const user = name === "service" ? await admin.createServicePrincipal(name) : await admin.createUser(name);
    const credential = await admin.issueAppCredential(app.id, user.id);
    sessions.set(name, { credential, userId: user.id, signal: new AbortController().signal });
  }
  const owner = sessions.get("owner");
  const member = sessions.get("member");
  sessions.set("mismatch", { ...member, userId: owner.userId });
  sessions.set("expired", { ...owner, signal: AbortSignal.abort() });
  const scoped = new HyperbotClient(server.address, owner.credential, { origin: applicationOrigin });
  const bot = await scoped.createBot("Private", "Assist.");
  const keys = new Map();
  const chat = createChatApp({
    baseUrl: server.address, applicationOrigin,
    hosted: {
      cookieName: "sid",
      async resolve(value) { return sessions.get(value); },
      async signOut(value) { sessions.delete(value); },
    },
    groupDirectory: async () => [{ id: owner.userId, name: "Owner" }, { id: member.userId, name: "Teammate", private: "omit" }],
    userProjectKeys: {
      has: id => keys.has(id),
      async save(id, key) { keys.set(id, key); },
    },
  });
  t.after(() => chat.close());
  function get(cookie, headers = {}, url = "/api/overview") {
    return chat.inject({ method: "GET", url, headers: { host, cookie, ...headers } });
  }
  const post = (name, origin = applicationOrigin, url = "/api/local/composio-key") => chat.inject({
    method: "POST", url, headers: { host, cookie: "sid=" + name, origin }, payload: { key: "test-project-key-" + name, userId: owner.userId },
  });
  for (const cookie of ["", "sid=unknown", "sid=owner; sid=member", "sid=expired"]) {
    assert.equal((await get(cookie, { "x-user-id": owner.userId, authorization: "Bearer " + owner.credential })).statusCode, 401);
  }
  assert.equal((await get("sid=member", { host: "other.example.test" })).statusCode, 403);
  assert.equal((await get("sid=member", { "sec-fetch-site": "cross-site" })).statusCode, 403);
  for (const name of ["service", "mismatch"]) assert.equal((await get("sid=" + name)).statusCode, 403);
  assert.equal((await post("owner", "https://other.example.test")).statusCode, 403);
  assert.equal((await post("owner", applicationOrigin, "/api/sign-in")).statusCode, 403);
  assert.equal(keys.size, 0);
  assert.equal((await post("owner")).statusCode, 200);
  assert.equal(keys.size, 1);
  const overview = await get("sid=owner");
  assert.equal(overview.headers["cache-control"], "no-store");
  assert.equal(overview.headers["set-cookie"], undefined);
  assert.ok(!overview.body.includes(owner.credential));
  assert.deepEqual(overview.json().projectKeySetup, { personal: true, configured: true });
  assert.equal(overview.json().bots[0].id, bot.id);
  const other = (await get("sid=member")).json();
  assert.equal(other.user.id, member.userId);
  assert.deepEqual(other.projectKeySetup, { personal: true, configured: false });
  assert.equal((await post("member")).statusCode, 200);
  assert.equal(keys.get(member.userId), "test-project-key-member");
  assert.equal(keys.get(owner.userId), "test-project-key-owner");
  assert.ok(!overview.body.includes("test-project-key"));
  assert.deepEqual(other.bots, []);
  assert.ok(other.features.includes("app-connections"));
  assert.ok((await get("sid=member", {}, "/api/connectors")).json().some(entry => entry.slug === "github_native"));

  const group = await scoped.createGroup("Team");
  const path = "/api/groups/" + group.id;
  const candidates = name => get("sid=" + name, {}, path + "/candidates");
  assert.deepEqual((await candidates("owner")).json(), [{ id: member.userId, name: "Teammate" }]);
  const add = memberId => chat.inject({ method: "POST", url: path + "/members",
    headers: { host, cookie: "sid=owner", origin: applicationOrigin }, payload: { kind: "user", memberId } });
  assert.equal((await add(sessions.get("service").userId)).statusCode, 404);
  assert.equal((await add(member.userId)).statusCode, 204);
  assert.deepEqual((await candidates("owner")).json(), []);
  assert.equal((await candidates("member")).statusCode, 403);
  const peer = new HyperbotClient(server.address, member.credential, { origin: applicationOrigin });
  await peer.postGroupMessage(group.id, { input: "Hello team", mentionedBotIds: [] }, "peer-message");
  assert.match((await get("sid=owner", {}, path + "/chat")).body, /Hello team/);

  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(applicationOrigin + "/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events")) return route.abort();
    const headers = await request.allHeaders();
    delete headers["accept-encoding"];
    const response = await chat.inject({ method: request.method(), url: url.pathname + url.search,
      headers: { ...headers, host }, payload: request.postData() ?? undefined });
    await route.fulfill({ status: response.statusCode, headers: response.headers, body: response.rawPayload });
  });
  await page.goto(applicationOrigin);
  await page.getByText("Sign in with your organization").waitFor();
  assert.equal(await page.locator("#chat-key").count(), 0);
  await page.context().addCookies([{ url: applicationOrigin, name: "sid", value: "member", httpOnly: true, secure: true }]);
  await page.reload();
  await page.getByLabel("Chat settings").click();
  await page.getByRole("button", { name: "Connected apps" }).click();
  await page.getByText("GitHub CLI", { exact: true }).first().waitFor();
  assert.equal(await page.locator("[data-project-key]").count(), 1);
  await page.keyboard.press("Escape");
  await page.locator("#nav-create").click();
  await page.getByText("New group", { exact: true }).last().click();
  await page.locator("#new-entry input[name=name]").fill("Browser group");
  await page.locator("#new-entry [type=submit]").click();
  await page.locator("#add-human select").selectOption({ label: "Owner" });
  await page.locator("#add-human button").click();
  await page.locator(".member-list li").nth(1).waitFor();
  assert.ok((await scoped.listGroups()).some(g => g.name === "Browser group"));
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByText("Sign in with your organization").waitFor();
  assert.equal((await get("sid=member")).statusCode, 401);
  assert.equal((await get("sid=owner")).statusCode, 200);
});
