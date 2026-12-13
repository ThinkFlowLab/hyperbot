import assert from "node:assert/strict";
import test from "node:test";
import { casePrompt, gaiaCases } from "../apps/chat/test/gaia-100-cases.mjs";

test("code delivery specifies the exact ASCII receipt without including the solution", () => {
  const cases = gaiaCases.filter(entry => entry.kind === "code");
  assert(cases.some(entry => entry.id === "HB-078"));
  assert(cases.some(entry => entry.id === "HB-080"));
  for (const entry of cases) {
    const prompt = casePrompt(entry, true);
    assert.match(prompt, /ASCII period/);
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
