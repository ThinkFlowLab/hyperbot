// Unit tests for issue #744: deterministic onboarding greeting and choice selection.
import assert from "node:assert/strict";
import test from "node:test";
import { defaultBotInstructions } from "../../../packages/contracts/dist/index.js";
import { isChineseLocale, needsOnboarding, onboardingCopy, onboardingOptions } from "../dist/ui/onboarding.js";

const labels = (name, apps = [], locale = "en-US") => onboardingOptions(name, apps, locale).map(({ label }) => label);

test("onboarding greeting addresses the owner and the Bot in the UI locale", () => {
  const english = onboardingCopy("en-US");
  assert.equal(english.greeting("Dana", "Scout"),
    "Hi Dana! I'm Scout. What would you like me to help you with? Pick a starting point, or tell me in your own words.");
  assert.equal(english.greeting("", "Scout"),
    "Hi! I'm Scout. What would you like me to help you with? Pick a starting point, or tell me in your own words.");
  assert.equal(english.somethingElse, "Something else");
  assert.equal(english.send, "Send");
  const chinese = onboardingCopy("zh-CN");
  assert.equal(chinese.greeting("丹阳", "Scout"), "丹阳，你好！我是 Scout。你希望我主要帮你做些什么？选一个方向，或者直接告诉我。");
  assert.equal(chinese.greeting("", "Scout"), "你好！我是 Scout。你希望我主要帮你做些什么？选一个方向，或者直接告诉我。");
  assert.equal(chinese.somethingElse, "其他");
  assert.equal(onboardingCopy("zh-TW").somethingElse, "其他");
  assert.equal(onboardingCopy(undefined).somethingElse, "Something else");
  for (const locale of ["zh", "zh-CN", "zh-Hans-CN", "ZH-hk"]) assert.equal(isChineseLocale(locale), true, locale);
  for (const locale of ["en", "en-US", "zho", "", undefined]) assert.equal(isChineseLocale(locale), false, String(locale));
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
  assert.deepEqual(labels("Helper", [], "zh-CN"), ["处理日常事务", "调研一个主题", "改进我的文字"]);

  for (const name of ["Helper", "QA", "Research writer", "Meeting notes tester", "写作 研究 测试 会议"]) {
    for (const apps of [[], ["github"], ["GitHub", "gmail"]]) {
      const options = onboardingOptions(name, apps, "en-US");
      assert(options.length >= 3 && options.length <= 4, name + " " + options.length);
      assert.equal(new Set(options.map(({ label }) => label)).size, options.length);
      for (const option of options) assert(option.label.trim() && option.message.trim());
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
