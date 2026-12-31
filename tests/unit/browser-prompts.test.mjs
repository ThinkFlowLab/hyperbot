import assert from "node:assert/strict";
import test from "node:test";
import { casePrompt, gaiaCases } from "../../apps/chat/test/gaia-100-cases.mjs";

test("code delivery specifies the exact ASCII receipt without including the solution", () => {
  const cases = gaiaCases.filter(entry => entry.kind === "code");
  assert.equal(cases.length, 10);
  assert(cases.some(entry => entry.id === "HB-076"));
  assert(cases.some(entry => entry.id === "HB-078"));
  assert(cases.some(entry => entry.id === "HB-080"));
  for (const entry of cases) {
    const prompt = casePrompt(entry, true);
    assert.match(prompt, /Only after approval and a successful save_text_artifact result/);
    assert.match(prompt, /copy the next line verbatim as your entire final reply/);
    assert.match(prompt, /ASCII period/);
    assert.equal(prompt, casePrompt({ ...entry, code: "hidden", checks: [], expected: "hidden" }, true));
    assert.equal(prompt.split("\n").at(-1), entry.expected);
    assert(!prompt.includes(entry.code));
  }
});

test("initial approval prompts describe both forms without revealing a later instruction or selection", () => {
  const cases = gaiaCases.filter(entry => entry.kind === "ask");
  assert(cases.some(entry => entry.id === "HB-083" && entry.steer));
  for (const entry of cases) {
    const prompt = casePrompt(entry, true);
    assert(prompt.includes("Selected: <choice> | <follow-up instruction>"));
    assert(prompt.endsWith("\nSelected: <choice>"));
    assert.equal(prompt, casePrompt({ ...entry, steer: "changed", answer: "changed", expected: "changed" }, true));
    if (entry.steer) assert(!prompt.includes(entry.steer));
  }
  for (const entry of gaiaCases) assert.equal(casePrompt(entry, false), `[${entry.id}] ${entry.prompt}`);
});

test("live document prompts request only the field value without supplying it", () => {
  const cases = gaiaCases.filter(entry => entry.kind === "document");
  assert.equal(cases.length, 10);
  assert(cases.some(entry => entry.id === "HB-026"));
  for (const entry of cases) {
    const prompt = casePrompt(entry, true);
    assert.match(prompt, /only the field value/);
    assert.match(prompt, /Omit the field name, colon/);
    assert(!prompt.includes(entry.expected));
    assert.equal(prompt, casePrompt({ ...entry, content: "other: hidden", expected: "hidden" }, true));
    assert.equal(casePrompt(entry, false), `[${entry.id}] ${entry.prompt}`);
  }
});

test("live reconciliation requires the currency before the computed total without leaking either answer", () => {
  const orders = gaiaCases.filter(entry => entry.kind === "join");
  assert.equal(orders.length, 10);
  assert(orders.some(entry => entry.id === "HB-062"));
  for (const entry of orders) {
    const prompt = casePrompt(entry, true);
    assert.match(prompt, /GBP before the amount/);
    assert(prompt.endsWith("<shipment reference> | GBP <total>"));
    assert.equal(prompt, casePrompt({ ...entry, reference: "hidden", expected: "hidden", quantity: 0 }, true));
    assert(!prompt.includes(entry.reference));
    assert(!prompt.includes(entry.expected.split("GBP ")[1]));
  }
});
