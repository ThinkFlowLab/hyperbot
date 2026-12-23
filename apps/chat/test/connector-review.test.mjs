import assert from "node:assert/strict";
import test from "node:test";
import { actionCard } from "@hyperbot/local-app/actions";

const args = { owner: "org", repo: "example", issue_number: 14, body: "<img src=x> Please review" };
const slug = "GITHUB_CREATE_AN_ISSUE_COMMENT";
const action = { id: "action", kind: "approval", connectionId: "account", toolName: "use_github_tool",
  parameters: { slug, arguments: args } };

test("GitHub approvals surface the action and target with escaped arguments for both tool paths", () => {
  for (const request of [action, { ...action, toolName: slug, parameters: args }]) {
    const card = actionCard(request, "Assistant");
    assert.match(card, /GitHub · Create an issue comment/);
    assert(card.includes("org/example #14"));
    assert(card.includes(slug));
    assert(card.includes("&lt;img src=x&gt; Please review"));
    assert(!card.includes("<img"));
    assert(card.includes("Allow once") && card.includes("Deny"));
  }
});

test("unrelated and malformed approvals keep the raw review details", () => {
  for (const request of [{ ...action, connectionId: undefined }, { ...action, parameters: { slug: "bad", arguments: args } }]) {
    const card = actionCard(request, "Assistant");
    assert(card.includes("use_github_tool"));
    assert(card.includes("Please review"));
  }
});

test("the private connector card directs owners back to chat after linking", () => {
  const request = { id: "request", toolName: "request_connector", parameters: { toolkit: "github" } };
  const card = actionCard(request, "Assistant", { reviewConnectors: true });
  assert(card.includes("Open Connected apps"));
  assert(card.includes("then choose Continue chat"));
  assert(card.includes('data-request-app="github"'));
  assert(!card.includes("Grant tool access separately"));
  assert(!actionCard(request, "Assistant").includes("Open Connected apps"));
});

test("only eligible Chat approvals offer scoped rules", () => {
  const descriptor = { tool: "unit", risk: "low", operation: "test", fingerprint: "a".repeat(64) };
  const local = { id: "local", kind: "approval", toolName: "unit", botId: "builder", parameters: {}, approvalPlan: descriptor };
  const options = { reviewRules: true };
  assert.match(actionCard(local, "Builder", options), /Save scoped rule/);
  assert.doesNotMatch(actionCard(local, "Builder"), /Save scoped rule/);
  for (const change of [{ connectionId: "app" }, { approvalPlan: undefined }, { toolName: "other" },
    { approvalPlan: { ...descriptor, risk: "critical" } }, { kind: "clarification", parameters: { question: "Test" } }]) {
    assert.doesNotMatch(actionCard({ ...local, ...change }, "Builder", options), /Save scoped rule/);
  }
});
