import type { Schedule } from "@hyperbot/contracts";

// Kept free of node:* types so packed extensions can type-check @hyperbot/automation
// without @types/node. ScheduleRecord adds the owner columns to Schedule.
export type CheckSubject = Pick<Schedule, "botId" | "groupId" | "conversationId" | "handoffBotId"> & {
  userId: string;
  appId: string | null;
};
export type CheckObservation = boolean | string | null | undefined | { wake?: boolean; prompt?: string; summary?: string; key?: string };
export type CheckSource = {
  effect: "read";
  granted(scope: Readonly<CheckSubject>): boolean;
  snapshot(scope: Readonly<CheckSubject>): CheckObservation;
};
export type CheckResult = { cursor: string[]; summary: string; prompt?: string };
