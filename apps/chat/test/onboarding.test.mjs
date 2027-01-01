// Unit tests for issue #744: deterministic onboarding greeting and choice selection.
import assert from "node:assert/strict";
import test from "node:test";
import { defaultBotInstructions } from "../../../packages/contracts/dist/index.js";
import { needsOnboarding, onboardingCopy, onboardingOptions } from "../dist/ui/onboarding.js";

const labels = (apps = []) => onboardingOptions(apps).map(({ label }) => label);

test("onboarding uses English copy and preserves display names", () => {
  assert.equal(onboardingCopy.greeting("Dana", "Scout"), "Hi Dana! I'm Scout. How can I help?");
  assert.equal(onboardingCopy.greeting("", "Scout"), "Hi! I'm Scout. How can I help?");
  assert.equal(onboardingCopy.greeting("丹阳", "助手"), "Hi 丹阳! I'm 助手. How can I help?");
});

test("onboarding choices depend only on connected apps", () => {
  assert.deepEqual(labels(), ["Help with everyday tasks", "Research a topic", "Improve my writing"]);
  assert.deepEqual(labels(["GitHub"]), ["Triage my GitHub repos", "Help with everyday tasks", "Research a topic"]);
  assert.deepEqual(labels(["gmail"]), labels());
  for (const apps of [[], ["github"], ["GitHub", "gmail"]]) {
    const options = onboardingOptions(apps);
    assert(options.length >= 3 && options.length <= 4);
    assert.equal(new Set(options.map(({ label }) => label)).size, options.length);
    for (const option of options) {
      assert(option.label.trim() && option.message.trim());
      assert.doesNotMatch(option.label + option.message, /\p{Script=Han}/u);
    }
  }
});

test("only an owned, empty Bot that still uses the creation default shows onboarding", () => {
  const fresh = { instructions: defaultBotInstructions };
  assert.equal(needsOnboarding(fresh, true), true);
  assert.equal(needsOnboarding(fresh, false), false);
  assert.equal(needsOnboarding({ instructions: "Check cited sources." }, true), false);
  assert.equal(needsOnboarding({ instructions: defaultBotInstructions, shared: true }, true), false);
  assert.equal(needsOnboarding(undefined, true), false);
});
