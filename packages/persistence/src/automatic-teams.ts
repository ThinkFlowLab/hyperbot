import type { ManagedRole } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

// Names and capabilities are data. Only the host decides actual grants.
export function roleKey(value: string) {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

export function parseRole(value: unknown): ManagedRole | undefined {
  if (!value || Array.isArray(value) || typeof value !== "object") return;
  const r = value as Record<string, unknown>;
  const valid = (s: unknown, limit: number): s is string =>
    typeof s === "string" && s.length <= limit && !!s.trim() && !s.includes("\0");
  const list = (items: unknown, limit: number): items is string[] =>
    Array.isArray(items) && items.length <= limit && items.every(i => valid(i, 80));
  if (!valid(r.name, 100) || !valid(r.description, 360) || !valid(r.instructions, 4000)
      || !list(r.capabilities, 12) || !r.capabilities.length || !list(r.required_tools ?? [], 16)
      || Object.keys(r).some(k => !["name", "description", "instructions", "capabilities", "required_tools"].includes(k))) return;
  return { name: r.name.trim(), instructions: r.instructions.trim(), description: r.description.trim(),
    capabilities: [...new Set(r.capabilities.map(s => s.trim()))],
    required_tools: [...new Set((r.required_tools as string[] | undefined) ?? [])] };
}

export function automaticTeam(db: Sqlite, groupId: string) {
  return db.get<{ ownerId: string; homeId: string }>(
    "SELECT owner_id AS ownerId, home_id AS homeId FROM automatic_teams WHERE group_id = ?", groupId);
}

export interface ManagedCandidate {
  id: string;
  name: string;
  description: string;
  capabilities: string[];
  tools: string[];
  projects?: string[];
}

export function teammates(db: Sqlite, owner: string, home: string, group: string) {
  // Before schema 91 roles had only a capability key. Keep the existing identity
  // and obtain a short purpose from its saved profile, without exposing the prompt.
  return db.all<{ id: string; name: string; removed: number; archived: number;
    description: string; skills: string | null }>(`
    SELECT t.bot_id AS id, b.name, m.left_at IS NOT NULL AS removed,
      b.archived_at IS NOT NULL AS archived, COALESCE(r.description, b.name) AS description, r.capabilities AS skills
    FROM automatic_teammates t JOIN bots b ON t.bot_id = b.id AND t.owner_id = b.owner_id
    LEFT JOIN managed_roles r ON r.bot_id = t.bot_id
    LEFT JOIN conversation_members m ON m.conversation_id = ? AND m.kind = 'bot' AND m.member_id = t.bot_id
    WHERE t.owner_id = ? AND t.home_id = ? ORDER BY t.rowid`, group, owner, home)
    .map(({skills, ...row}) => ({...row, capabilities: skills ? JSON.parse(skills) as string[] : [row.name]}));
}

export function sameRole(candidate: Pick<ManagedCandidate, "name" | "description" | "capabilities">, role: ManagedRole) {
  // A shared tag set or display name alone cannot authorize an implicit
  // match. Home can explicitly select an eligible ID for semantic reuse.
  if (roleKey(candidate.description) !== roleKey(role.description)) return false;
  if (roleKey(candidate.name) === roleKey(role.name)) return true;
  const tags = (items: string[]) => JSON.stringify([...new Set(items.map(roleKey))].sort());
  return new Set(role.capabilities.map(roleKey)).size > 1 && tags(candidate.capabilities) === tags(role.capabilities);
}

export function recentProjects(db: Sqlite, groupId: string, botId: string) {
  return db.all<{ project: string }>(`
    SELECT s.project FROM bot_sessions s JOIN project_turns p ON p.session_id = s.id
    WHERE s.conversation_id = ? AND s.bot_id = ? AND s.project <> ''
    GROUP BY s.id ORDER BY max(p.rowid) DESC LIMIT 16`, groupId, botId).map(row => row.project);
}

export function projectHistory(db: Sqlite, runId: string) {
  // Only previously delivered work in this Bot's project. Never feed back
  // private summaries, failed attempts or unrelated room messages.
  return db.all<{ id: string; input: string; output: string }>(`
    SELECT r.id, r.handoff_instruction AS input, m.text AS output
    FROM project_turns current
    JOIN project_turns past ON past.session_id = current.session_id AND past.rowid < current.rowid
    JOIN runs r ON r.id = past.run_id
    JOIN messages m ON m.run_id = r.id AND m.conversation_id = r.conversation_id AND m.author_id = r.bot_id
    WHERE current.run_id = ? AND r.state = 'succeeded' AND r.handoff_instruction IS NOT NULL
    ORDER BY past.rowid DESC LIMIT 32`, runId).reverse().map(({ id, input, output }) =>
      ({ kind: "turn" as const, id, value: { input, output } }));
}
