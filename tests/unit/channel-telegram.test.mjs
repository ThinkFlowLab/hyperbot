import assert from "node:assert/strict";
import test from "node:test";
import { send, verifyUpdate } from "../../packages/channel-telegram/dist/index.js";

const secret = "local-webhook-fixture-token";
const incoming = (body, key = secret) => new Request("https://fixture.invalid/", {
  method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": key }, body: JSON.stringify(body),
});
const from = { id: 42, is_bot: false };
const message = { text: "hello", date: Math.floor(Date.now() / 1000), from, chat: { id: 42, type: "private" } };

test("Telegram accepts only authenticated direct updates from a matching human sender", async () => {
  const update = { update_id: 7, message };
  assert.deepEqual(await verifyUpdate(incoming(update), secret), { id: "7", peer: "42", text: "hello" });
  assert.equal(await verifyUpdate(incoming(update, "wrong"), secret), undefined);
  for (const patch of [{ date: 1 }, { from: { ...from, is_bot: true } }, { from: { ...from, id: 1 } },
    { chat: { id: 42, type: "group" } }, { text: "/answer bad" }]) {
    assert.equal(await verifyUpdate(incoming({ ...update, message: { ...message, ...patch } }), secret), undefined);
  }
  const headers = incoming({}).headers;
  const request = body => new Request("https://fixture.invalid", { method: "POST", headers, body, duplex: "half" });
  assert.equal(await verifyUpdate(request("{"), secret), undefined);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65537)); },
    cancel() { cancelled = true; },
  });
  assert.equal(await verifyUpdate(request(stream), secret), undefined);
  assert(cancelled);
  const callback = { from, message, data: "approve:" + "a".repeat(32) };
  assert.equal((await verifyUpdate(incoming({ update_id: 8, callback_query: callback }), secret)).decision, "approve");
  callback.from = { ...from, id: 43 };
  assert.equal(await verifyUpdate(incoming({ update_id: 8, callback_query: callback }), secret), undefined);
});

test("delivery accepts only explicit success, rejects redirects and suppresses token-bearing errors", async () => {
  const deliver = transport => send("1:fixture", "42", { text: "test" }, AbortSignal.timeout(2000), transport);
  await deliver(async (_url, init) => Response.json({ ok: init.redirect === "error" && init.body.get("chat_id") === "42" }));
  await assert.rejects(deliver(async () => Response.json({ ok: false })), /unavailable/);
  const failure = new Response("denied", { status: 403 });
  await assert.rejects(deliver(async () => failure), /unavailable/);
  assert(failure.bodyUsed);
  await assert.rejects(deliver(async url => { throw Error(url); }), { message: "Telegram delivery unavailable" });
});
