import { defaultBotInstructions } from "@hyperbot/contracts";

export type OnboardingOption = { label: string; message: string };
export type OnboardingCopy = {
  greeting: (owner: string, bot: string) => string;
  prompt: string;
  somethingElse: string;
  placeholder: string;
  send: string;
};

type Role = "github" | "research" | "writing" | "everyday";

const english: Record<Role, OnboardingOption> = {
  github: { label: "Triage my GitHub repos", message: "Help me triage my GitHub repositories: summarize open issues and pull requests that need attention, and suggest what to do first." },
  research: { label: "Research a topic", message: "Be my research partner. Help me investigate a topic, compare sources and summarize the evidence." },
  writing: { label: "Improve my writing", message: "Be my writing coach. Help me draft and polish text while keeping my voice." },
  everyday: { label: "Help with everyday tasks", message: "Be my everyday assistant. Help me organize tasks, draft replies and compare options." },
};

export const onboardingCopy: OnboardingCopy = {
  greeting: (owner, bot) => `Hi${owner ? " " + owner : ""}! I'm ${bot}. How can I help?`,
  prompt: "Choose a starting point", somethingElse: "Something else", placeholder: "Describe your task", send: "Send",
};

/** Use configured integrations and stable defaults, independent of the display name. */
export function onboardingOptions(connectedApps: readonly string[]): OnboardingOption[] {
  const github = connectedApps.some(app => app.toLowerCase() === "github");
  return github ? [english.github, english.everyday, english.research]
    : [english.everyday, english.research, english.writing];
}

/** True for an owned Bot that still has the creation default and no conversation history yet. */
export function needsOnboarding(bot: { instructions: string; shared?: true } | undefined, empty: boolean) {
  return empty && !!bot && !bot.shared && bot.instructions === defaultBotInstructions;
}
