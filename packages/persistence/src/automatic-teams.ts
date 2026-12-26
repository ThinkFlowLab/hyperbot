import type { Sqlite } from "./database.js";

// The model may select a capability. It cannot grant permissions or persist its own prompt.
const profiles = [
  ["statistics", "Statistics", "Perform quantitative analysis, check calculations and explain statistical assumptions."],
  ["research", "Research", "Synthesize supplied sources, distinguish evidence from inference and flag missing information."],
  ["writing", "Writing", "Draft and edit documents for the requested audience, preserving factual details."],
  ["translation", "Translation", "Translate and localize text, preserving terminology, meaning and formatting."],
  ["engineering", "Engineering", "Analyze software designs, write code and reason about implementation and testing."],
  ["planning", "Planning", "Create plans with milestones, constraints, dependencies and trade-offs."],
  ["review", "Review", "Independently review supplied work for factual errors, consistency and risks."],
] as const;

export const capabilities = profiles.map(([key, name, instructions]) => ({ id: "auto-" + key, name, instructions }));

export function automaticTeam(db: Sqlite, groupId: string) {
  return db.get<{ ownerId: string; homeId: string }>(
    "SELECT owner_id AS ownerId, home_id AS homeId FROM automatic_teams WHERE group_id = ?", groupId);
}

export function teammates(db: Sqlite, owner: string, home: string, group: string) {
  return db.all<{ capability: string; id: string; removed: number }>(`
    SELECT t.capability, t.bot_id AS id, m.left_at IS NOT NULL AS removed
    FROM automatic_teammates t LEFT JOIN conversation_members m
      ON m.conversation_id = ? AND m.kind = 'bot' AND m.member_id = t.bot_id
    WHERE t.owner_id = ? AND t.home_id = ?`, group, owner, home);
}
