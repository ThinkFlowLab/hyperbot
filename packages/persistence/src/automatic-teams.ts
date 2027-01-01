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
  deliveries?: { project: string; resume_from: string }[];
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

// Keep short references independent of context compaction. Only the last
// published answer per project before this request can extend the window.
// Never copy old bodies, private chats or draft instructions into the roster.
export function recentDeliveries(db: Sqlite, group: string, origin: string, home: string, owner: string) {
  return db.all<{ bot: string; project: string; resume_from: string }>(`
    SELECT bot, project, resume_from FROM (
      SELECT s.bot_id AS bot, s.project, m.id AS resume_from, m.sequence,
        row_number() OVER (PARTITION BY s.id ORDER BY m.sequence DESC) AS position
      FROM messages m JOIN runs child ON child.id = m.run_id
      JOIN runs parent ON parent.id = child.parent_run_id
      JOIN project_turns pt ON pt.run_id = child.id
      JOIN bot_sessions s ON s.id = pt.session_id AND s.bot_id = child.bot_id AND s.conversation_id = m.conversation_id
      WHERE m.conversation_id = ? AND m.sequence < (SELECT sequence FROM messages WHERE id = ? AND conversation_id = ?)
        AND m.author_kind = 'bot' AND m.author_id = child.bot_id AND m.source = 'chat' AND m.text <> ''
        AND child.group_id = m.conversation_id AND parent.group_id = m.conversation_id
        AND child.state = 'succeeded' AND child.bot_id <> parent.bot_id AND s.project <> ''
        AND parent.bot_id = ? AND parent.owner_id = ? AND child.owner_id = parent.owner_id
        AND child.application_id IS NULL AND parent.application_id IS NULL
    ) WHERE position = 1 ORDER BY sequence DESC LIMIT 16
  `, group, origin, group, home, owner);
}

// A conflicting label can veto a proposed continuation, never choose a
// recipient. Only consider eligible public deliveries from before this turn.
function supportsReference(text: string, project: string, reference: string, alternatives: string[]) {
  const boundaries = new Set([text.length]);
  for (const { index } of new Intl.Segmenter("und", { granularity: "word" }).segment(text)) {
    boundaries.add(index);
  }
  function* spans(label: string) {
    if (!label) return;
    for (let i = text.indexOf(label); i >= 0; i = text.indexOf(label, i + 1)) {
      if (boundaries.has(i) && boundaries.has(i + label.length)) yield i;
    }
  }
  // An occurrence inside a longer project label cannot prove its prefix.
  const ends = new Uint32Array(text.length);
  for (const other of new Set(alternatives)) {
    if (other === project) continue;
    for (const start of spans(other)) {
      if (!reference) return false;
      ends[start] = Math.max(ends[start], start + other.length);
    }
  }
  if (!reference) return true;
  let covered = 0, cursor = 0;
  for (const start of spans(project)) {
    while (cursor <= start) covered = Math.max(covered, ends[cursor++]);
    if (covered < start + project.length) return true;
  }
  return false;
}

// A quote narrows a verified continuation. It never grants access to a project.
// A previous answer and a newer delivery may refer to the same session.
export function matchesReplySession(db: Sqlite, group: string, origin: string, owner: string, receipt: string,
                                    target?: { project: string; reference?: string; alternatives?: string[] }) {
  const request = db.get<{ quote: string | null; sequence: number; text: string }>(`
    SELECT reply_to_id AS quote, sequence, text FROM messages
    WHERE id = ? AND conversation_id = ? AND author_kind = 'user' AND author_id = ?
  `, origin, group, owner);
  if (!request) return false;
  // Core interprets intent. The host can validate evidence, never infer a
  // destination by scanning for project names (they can also be captions).
  if (target) {
    const { reference, project } = target;
    if (reference === undefined && request.quote === null) return false;
    if (reference && roleKey(reference) !== project) return false;
    if (request.quote === null) {
      return supportsReference(roleKey(request.text), project, reference ?? "", target.alternatives ?? []);
    }
  }
  if (request.quote === null) return true;
  return !!db.get(`
    SELECT 1 FROM messages reply
    JOIN project_turns selected ON selected.run_id = reply.run_id
    JOIN bot_sessions session ON session.id = selected.session_id AND session.conversation_id = reply.conversation_id
    JOIN project_turns prior ON prior.session_id = selected.session_id
    JOIN runs child ON child.id = prior.run_id AND child.bot_id = session.bot_id
    JOIN runs parent ON parent.id = child.parent_run_id AND parent.group_id = child.group_id
    JOIN messages quoted ON quoted.id = ? AND quoted.conversation_id = reply.conversation_id
    WHERE reply.id = ? AND reply.conversation_id = ? AND reply.sequence < ? AND quoted.sequence < ?
      AND child.group_id = reply.conversation_id AND child.state = 'succeeded'
      AND child.owner_id = ? AND parent.owner_id = child.owner_id
      AND ((quoted.author_kind = 'bot' AND quoted.author_id = child.bot_id AND quoted.run_id = child.id)
        OR (quoted.author_kind = 'user' AND quoted.author_id = parent.owner_id AND quoted.id = parent.origin_message_id))
  `, request.quote, receipt, group, request.sequence, request.sequence, owner);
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
