// Unit tests for issue #370: chat route parsing/building, plain-text formatting, and message action toolbar/menu markup.
import assert from "node:assert/strict";
import test from "node:test";
import { chatRouteHash, messageActions, messagePlainText, parseChatRoute } from "../../apps/chat/src/ui/message-actions.ts";

test("parseChatRoute parses bot, group, conversation, and message deep-link fragments", () => {
  assert.deepEqual(parseChatRoute("#bot/bot-1"), { kind: "bot", id: "bot-1" });
  assert.deepEqual(parseChatRoute("#bot/bot-1/conv-2"), { kind: "bot", id: "bot-1", conversationId: "conv-2" });
  assert.deepEqual(parseChatRoute("#bot/bot-1/message/msg-3"), { kind: "bot", id: "bot-1", messageId: "msg-3" });
  assert.deepEqual(parseChatRoute("#bot/bot-1/conv-2/message/msg-3"), {
    kind: "bot",
    id: "bot-1",
    conversationId: "conv-2",
    messageId: "msg-3",
  });
  assert.deepEqual(parseChatRoute("#group/grp-9"), { kind: "group", id: "grp-9" });
  assert.deepEqual(parseChatRoute("#group/grp-9/message/msg-7"), { kind: "group", id: "grp-9", messageId: "msg-7" });
});

test("parseChatRoute rejects malformed or unsafe hashes", () => {
  for (const bad of [
    "",
    "#",
    "#unknown/123",
    "#group/grp-1/extra",
    "#group/grp-1/message",
    "#group/grp-1/conv-1/message/msg-1",
    "#bot/bot-1/message",
    "#bot/bot-1/conv-1/other/msg-1",
    "#bot/bot-1/message/<script>",
  ]) {
    assert.equal(parseChatRoute(bad), undefined, "expected undefined for " + bad);
  }
});

test("chatRouteHash builds canonical hashes and round-trips through parseChatRoute", () => {
  assert.equal(chatRouteHash({ kind: "bot", id: "b1" }), "#bot/b1");
  assert.equal(chatRouteHash({ kind: "bot", id: "b1", conversationId: "c1" }), "#bot/b1/c1");
  assert.equal(chatRouteHash({ kind: "bot", id: "b1", conversationId: "c1" }, "m1"), "#bot/b1/c1/message/m1");
  assert.equal(chatRouteHash({ kind: "group", id: "g1" }), "#group/g1");
  assert.equal(chatRouteHash({ kind: "group", id: "g1" }, "m2"), "#group/g1/message/m2");

  const botLink = chatRouteHash({ kind: "bot", id: "b1", conversationId: "c1" }, "m1");
  assert.deepEqual(parseChatRoute(botLink), { kind: "bot", id: "b1", conversationId: "c1", messageId: "m1" });
  const groupLink = chatRouteHash({ kind: "group", id: "g1" }, "m2");
  assert.deepEqual(parseChatRoute(groupLink), { kind: "group", id: "g1", messageId: "m2" });
});

test("messagePlainText formats plain and quoted messages cleanly", () => {
  assert.equal(messagePlainText("Alice", "  Hello world  "), "Hello world");
  assert.equal(
    messagePlainText("Alice", "  Sounds good! ", { authorName: "Bot", text: "Line 1\n  Line 2" }),
    "Alice: (replying to Bot: Line 1 Line 2) Sounds good!"
  );
  assert.equal(
    messagePlainText("", "Follow-up", { authorName: "Bot", text: "Original" }),
    "(replying to Bot: Original) Follow-up"
  );
});

test("messageActions renders expected toolbar, menu items, conditional actions, and escapes IDs", () => {
  const ownHtml = messageActions({ id: "msg-1", own: true, pinned: false, edited: false, hasRequestId: true });
  assert.match(ownHtml, /role="toolbar"/);
  assert.match(ownHtml, /aria-controls="message-menu-msg-1"/);
  assert.match(ownHtml, /data-cmd="quote-message"[^>]*aria-label="Quote reply"/);
  assert.match(ownHtml, /data-cmd="copy-request-id"[^>]*>Copy request ID</);
  assert.match(ownHtml, /data-cmd="copy-message-link"[^>]*>Copy link</);
  assert.match(ownHtml, /data-cmd="read-aloud"[^>]*>Read aloud</);
  assert.match(ownHtml, /data-cmd="share-message"[^>]*>Forward\/Share</);
  assert.match(ownHtml, /data-cmd="pin-message"[^>]*>Pin</);
  assert.match(ownHtml, /data-cmd="edit-message"[^>]*>Edit</);
  assert.match(ownHtml, /data-cmd="delete-message"[^>]*class="danger">Delete</);
  assert.match(ownHtml, /data-cmd="report-message"[^>]*>Report</);

  const botHtml = messageActions({ id: "msg-2", own: false, pinned: true, edited: false, hasRequestId: false });
  assert.doesNotMatch(botHtml, /data-cmd="copy-request-id"/);
  assert.doesNotMatch(botHtml, /data-cmd="edit-message"/);
  assert.match(botHtml, /data-cmd="pin-message"[^>]*>Unpin</);

  const escapedHtml = messageActions({ id: 'a"b<c>&\'d', own: false, pinned: false, edited: false, hasRequestId: false });
  assert.doesNotMatch(escapedHtml, /<c>/);
  assert.match(escapedHtml, /data-actions-for="a&quot;b&lt;c&gt;&amp;&#39;d"/);
});
