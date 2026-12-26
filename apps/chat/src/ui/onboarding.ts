import { defaultBotInstructions } from "@hyperbot/contracts";

export type OnboardingOption = { label: string; message: string };
export type OnboardingCopy = {
  greeting: (owner: string, bot: string) => string;
  prompt: string;
  somethingElse: string;
  placeholder: string;
  send: string;
};

type Role = "github" | "testing" | "research" | "writing" | "meetings" | "planning" | "everyday" | "sources";

const english: Record<Role, OnboardingOption> = {
  github: { label: "Triage my GitHub repos", message: "Help me triage my GitHub repositories: summarize open issues and pull requests that need attention, and suggest what to do first." },
  testing: { label: "Plan and review tests", message: "Be my testing assistant. Help me plan test cases, review results and find gaps in coverage." },
  research: { label: "Research a topic", message: "Be my research partner. Help me investigate a topic, compare sources and summarize the evidence." },
  writing: { label: "Improve my writing", message: "Be my writing coach. Help me draft and polish text while keeping my voice." },
  meetings: { label: "Turn notes into actions", message: "Help me turn meeting notes into decisions, open questions and next steps with owners." },
  planning: { label: "Plan a task", message: "Help me plan a task: break my goal into steps and flag any missing information." },
  everyday: { label: "Help with everyday tasks", message: "Be my everyday assistant. Help me organize tasks, draft replies and compare options." },
  sources: { label: "Compare options", message: "Help me compare options and recommend one, explaining the trade-offs." },
};

export const onboardingCopy: OnboardingCopy = {
  greeting: (owner, bot) => `Hi${owner ? " " + owner : ""}! I'm ${bot}. How can I help?`,
  prompt: "Choose a starting point", somethingElse: "Something else", placeholder: "Describe your task", send: "Send",
};

const keywords: [Role, RegExp][] = [
  ["testing", /\b(test|tests|testing|qa)\b|测试|质量/iu],
  ["research", /research|scout|调研|研究|检索/iu],
  ["writing", /writ|editor|编辑|写作|文案/iu],
  ["meetings", /meeting|notes|会议|纪要/iu],
];

/** Picks 3–4 deterministic suggestions from connected apps, the Bot name and general defaults. */
export function onboardingOptions(botName: string, connectedApps: readonly string[]): OnboardingOption[] {
  const roles: Role[] = [];
  const add = (role: Role) => { if (!roles.includes(role) && roles.length < 4) roles.push(role); };
  if (connectedApps.some((app) => app.toLowerCase() === "github")) add("github");
  for (const [role, pattern] of keywords) if (pattern.test(botName)) add(role);
  for (const role of ["everyday", "research", "writing", "planning", "sources"] as const) {
    if (roles.length >= 3) break;
    add(role);
  }
  return roles.map((role) => english[role]);
}

/** True for an owned Bot that still has the creation default and no conversation history yet. */
export function needsOnboarding(bot: { instructions: string; shared?: true } | undefined, empty: boolean) {
  return empty && !!bot && !bot.shared && bot.instructions === defaultBotInstructions;
}
