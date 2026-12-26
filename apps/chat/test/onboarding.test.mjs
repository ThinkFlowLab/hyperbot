// Unit tests for issue #744: deterministic onboarding greeting and choice selection.
import assert from "node:assert/strict";
import test from "node:test";
import { defaultBotInstructions } from "../../../packages/contracts/dist/index.js";
import { needsOnboarding, onboardingCopy, onboardingOptions } from "../dist/ui/onboarding.js";

const labels = (name, apps = []) => onboardingOptions(name, apps).map(({ label }) => label);

test("onboarding uses English copy and preserves display names", () => {
  assert.equal(onboardingCopy.greeting("Dana", "Scout"), "Hi Dana! I'm Scout. How can I help?");
  assert.equal(onboardingCopy.greeting("", "Scout"), "Hi! I'm Scout. How can I help?");
  assert.equal(onboardingCopy.greeting("丹阳", "助手"), "Hi 丹阳! I'm 助手. How can I help?");
});

test("onboarding choices are deterministic, 3–4 unique suggestions derived from apps and the Bot name", () => {
  assert.deepEqual(labels("Helper"), ["Help with everyday tasks", "Research a topic", "Improve my writing"]);
  assert.deepEqual(labels("Helper"), labels("Helper"));
  assert.deepEqual(labels("QA tester"), ["Plan and review tests", "Help with everyday tasks", "Research a topic"]);
  assert.equal(labels("Writing coach")[0], "Improve my writing");
  assert.equal(labels("Meeting notes")[0], "Turn notes into actions");
  assert.equal(labels("Research scout")[0], "Research a topic");
  assert.equal(labels("测试助手")[0], "Plan and review tests");
  assert.deepEqual(labels("Helper", ["GitHub"]), ["Triage my GitHub repos", "Help with everyday tasks", "Research a topic"]);
  assert.equal(labels("Helper", ["gmail"]).includes("Triage my GitHub repos"), false);

  for (const name of ["Helper", "QA", "Research writer", "Meeting notes tester", "写作 研究 测试 会议"]) {
    for (const apps of [[], ["github"], ["GitHub", "gmail"]]) {
      const options = onboardingOptions(name, apps);
      assert(options.length >= 3 && options.length <= 4, name + " " + options.length);
      assert.equal(new Set(options.map(({ label }) => label)).size, options.length);
      for (const option of options) {
        assert(option.label.trim() && option.message.trim());
        assert.doesNotMatch(option.label + option.message, /\p{Script=Han}/u);
      }
    }
  }
  // "contest" is not a testing keyword.
  assert.equal(labels("Contest planner").includes("Plan and review tests"), false);
});

test("only an owned, empty Bot that still uses the creation default shows onboarding", () => {
  const fresh = { instructions: defaultBotInstructions };
  assert.equal(needsOnboarding(fresh, true), true);
  assert.equal(needsOnboarding(fresh, false), false);
  assert.equal(needsOnboarding({ instructions: "Check cited sources." }, true), false);
  assert.equal(needsOnboarding({ instructions: defaultBotInstructions, shared: true }, true), false);
  assert.equal(needsOnboarding(undefined, true), false);
});
