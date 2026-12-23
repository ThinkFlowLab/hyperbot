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

const chinese: Record<Role, OnboardingOption> = {
  github: { label: "整理我的 GitHub 仓库", message: "帮我整理 GitHub 仓库：总结需要关注的 issue 和 pull request，并建议先处理哪些。" },
  testing: { label: "规划和检查测试", message: "做我的测试助手，帮我规划测试用例、检查结果并找出覆盖缺口。" },
  research: { label: "调研一个主题", message: "做我的研究伙伴，帮我调研一个主题、比较资料来源并总结证据。" },
  writing: { label: "改进我的文字", message: "做我的写作教练，帮我起草和润色文字，同时保留我的风格。" },
  meetings: { label: "把会议记录变成行动项", message: "帮我把会议记录整理成决定、待解决问题和下一步行动，并注明负责人。" },
  planning: { label: "规划一项任务", message: "帮我规划一项任务：把目标拆成步骤，并指出缺少的信息。" },
  everyday: { label: "处理日常事务", message: "做我的日常助手，帮我整理待办、起草回复和比较选项。" },
  sources: { label: "比较不同选项", message: "帮我比较几个选项并推荐一个，说明各自的利弊。" },
};

export function isChineseLocale(locale: string | undefined) {
  return /^zh\b/i.test(locale ?? "");
}

export function onboardingCopy(locale: string | undefined): OnboardingCopy {
  return isChineseLocale(locale) ? {
    greeting: (owner, bot) => `${owner ? owner + "，" : ""}你好！我是 ${bot}。你希望我主要帮你做些什么？选一个方向，或者直接告诉我。`,
    prompt: "选择一个开始方式", somethingElse: "其他", placeholder: "说说你希望我怎么帮你", send: "发送",
  } : {
    greeting: (owner, bot) => `Hi${owner ? " " + owner : ""}! I'm ${bot}. What would you like me to help you with? Pick a starting point, or tell me in your own words.`,
    prompt: "Choose how to get started", somethingElse: "Something else", placeholder: "Describe how you'd like me to help", send: "Send",
  };
}

const keywords: [Role, RegExp][] = [
  ["testing", /\b(test|tests|testing|qa)\b|测试|质量/iu],
  ["research", /research|scout|调研|研究|检索/iu],
  ["writing", /writ|editor|编辑|写作|文案/iu],
  ["meetings", /meeting|notes|会议|纪要/iu],
];

/** Picks 3–4 deterministic suggestions from connected apps, the Bot name and general defaults. */
export function onboardingOptions(botName: string, connectedApps: readonly string[], locale: string | undefined): OnboardingOption[] {
  const roles: Role[] = [];
  const add = (role: Role) => { if (!roles.includes(role) && roles.length < 4) roles.push(role); };
  if (connectedApps.some((app) => app.toLowerCase() === "github")) add("github");
  for (const [role, pattern] of keywords) if (pattern.test(botName)) add(role);
  for (const role of ["everyday", "research", "writing", "planning", "sources"] as const) {
    if (roles.length >= 3) break;
    add(role);
  }
  const table = isChineseLocale(locale) ? chinese : english;
  return roles.map((role) => table[role]);
}

/** True for an owned Bot that still has the creation default and no conversation history yet. */
export function needsOnboarding(bot: { instructions: string; shared?: true } | undefined, empty: boolean) {
  return empty && !!bot && !bot.shared && bot.instructions === defaultBotInstructions;
}
