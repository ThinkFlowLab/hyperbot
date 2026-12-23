import assert from "node:assert/strict";
import test from "node:test";
import { requestConnectorTool } from "@hyperbot/contracts";
import { actionCard } from "@hyperbot/local-app/actions";

const question = (parameters, toolName = "ask_user") => ({ id: "q1", runId: "r1", botId: "b1", kind: "clarification",
  status: "pending", toolName, parameters, expiresAt: "2099-01-01T00:00:00.000Z", resolution: null });
const buttons = (html) => [...html.matchAll(/<button[^>]*data-answer="([^"]*)"[^>]*>(.*?)<\/button>/g)].map(([, answer, label]) => ({ answer, label }));

test("ask_user options render labeled choice rows with an inline Something else input", () => {
  for (const parameters of [
    { question: "Which format?", options: ["Text", "Markdown"] },
    { question: "Which format?", options: ["Text", "Markdown"], allowOther: true },
  ]) {
    const card = actionCard(question(parameters), "Writer");
    assert.match(card, /class="choices"/);
    const rows = buttons(card);
    assert.deepEqual(rows.map(({ answer }) => answer), ["Text", "Markdown"]);
    assert.match(rows[0].label, /<span class="choice-letter" aria-hidden="true">A<\/span><span>Text<\/span>/);
    assert.match(rows[1].label, /aria-hidden="true">B<\/span><span>Markdown<\/span>/);
    assert.match(card, /<form class="inline-form answer-form choice choice-other" data-id="q1">/);
    assert.match(card, /aria-hidden="true">C<\/span><input name="answer" maxlength="2000" required aria-label="Something else"/);
    assert.match(card, /<button type="submit">Submit answer<\/button>/);
  }
});

test("ask_user with allowOther false keeps the closed option buttons", () => {
  const card = actionCard(question({ question: "Which format?", options: ["Text", "Markdown"], allowOther: false }), "Writer");
  assert.doesNotMatch(card, /answer-form|Something else|choice-letter/);
  assert.deepEqual(buttons(card).map(({ answer }) => answer), ["Text", "Markdown"]);
});

test("free-text-only questions keep the plain answer form", () => {
  const card = actionCard(question({ question: "Name?" }), "Writer");
  assert.match(card, /<form class="inline-form answer-form" data-id="q1"><input name="answer" maxlength="2000" required aria-label="Answer">/);
  assert.doesNotMatch(card, /Something else/);
});

test("option labels are escaped and the connector request card is unchanged", () => {
  const card = actionCard(question({ question: "Pick", options: ["<b>Bold</b>", "Plain \"quoted\""] }), "Writer");
  assert(!card.includes("<b>Bold"));
  assert(card.includes("&lt;b&gt;Bold&lt;/b&gt;"));
  assert(card.includes("data-answer="));
  const connector = actionCard(question({ toolkit: "github" }, requestConnectorTool), "Writer");
  assert.doesNotMatch(connector, /Something else|choice-letter/);
  assert.deepEqual(buttons(connector).map(({ answer }) => answer), ["Connected", "Decline"]);
});
