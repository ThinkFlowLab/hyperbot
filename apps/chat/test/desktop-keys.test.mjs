import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { createChatApp } from "../dist/server.js";

test("desktop forwards Escape and Tab only during focused takeover and Alt twice leaves the screen", { timeout: 20_000 }, async t => {
  const app = createChatApp({ baseUrl: "http://127.0.0.1:1", credential: "fixture", accessKey: "fixture-browser-key" });
  t.after(() => app.close());
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const events = [];
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  let held = false;
  await page.route("**/api/bots/b/computer**", route => {
    const req = route.request();
    if (req.url().endsWith("/frame")) return route.fulfill({ contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"/>' });
    if (req.url().endsWith("/lease")) {
      held = req.method() === "POST";
      return route.fulfill({ json: { token: "fixture", computerId: "c", expiresAt } });
    }
    if (req.url().endsWith("/input")) {
      events.push(req.postDataJSON().input);
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { state: held ? "takeover" : "ready", id: "c", width: 200, height: 100, leaseExpiresAt: expiresAt } });
  });
  await page.goto(origin);
  const open = () => page.evaluate(async () => {
    const { openDesktop } = await import("/shared/desktop.js");
    openDesktop({ botId: "b", name: "Reader" }, () => {});
  });
  const screen = page.locator("#desktop-frame");
  const dialog = page.locator("#desktop");
  const focused = locator => locator.evaluate(el => document.activeElement === el);
  const press = key => page.keyboard.press(key);
  const dismiss = async () => {
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });
  };
  await open();
  await screen.focus();
  await press("Tab");
  assert(!await focused(screen));
  await screen.focus();
  await dismiss();
  await open();
  await page.locator("#take-desktop").click();
  await page.locator("#desktop-paste").waitFor();
  const input = () => page.waitForResponse(r => r.url().endsWith("/input"));
  await Promise.all([input(), screen.click()]);
  assert(await focused(screen));
  for (const key of ["Escape", "Tab", "Alt", "a"]) {
    if (key === "Alt") await press(key);
    else await Promise.all([input(), press(key)]);
    assert(await focused(screen), key);
  }
  assert.match(await page.locator("#desktop-owner").innerText(), /double-tap.*Alt/i);
  await press("Alt");
  assert(await focused(screen), "intervening character interrupts the chord");
  await press("Alt");
  assert(await focused(page.locator("#return-desktop")));
  await dismiss();
  for (const id of ["desktop-paste", "desktop-url"]) {
    await open();
    await page.locator("#" + id + " input").waitFor();
    await page.locator("#" + id + " input").focus();
    await dismiss();
  }
  assert(held);
  assert.equal(events[0].type, "click");
  assert.deepEqual(events.slice(1), ["Escape", "Tab", "a"].map(key => ({ type: "key", keys: [key] })));
});
