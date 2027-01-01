import { randomUUID } from "node:crypto";
import type { ArtifactReference, Conversation, ConversationDetails, ConversationMember, Group, GroupRouteDecision, MemberKind,
  Message, MessageEvent, MessageQuote } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

type MessageInput = Pick<Message, "conversationId" | "authorKind" | "authorId" | "authorName" | "text">
  & { id?: string; mentionedBotIds?: string[]; key?: string | null; runId?: string | null;
    source?: Message["source"]; artifacts?: ArtifactReference[]; replyToMessageId?: string; routing?: GroupRouteDecision };

// Match the SQL projection in order. Sequence is internal to page and event cursors.
type MessageRow = [
  sequence: number, id: string, conversationId: string, authorKind: Message["authorKind"], authorId: string,
  authorName: string, source: Message["source"], text: string, mentions: string, at: string, runId: Message["runId"],
  attachments: string, routeDecision: string | null, sourceIds: string | null, authorIsService: number, quote: string | null,
];
const messageColumns = `sequence, id, conversation_id AS conversationId, author_kind AS authorKind, author_id AS authorId,
  author_name AS authorName, source, text, mentions AS mentionedBotIds, at, run_id AS runId, attachments, group_route AS routeDecision,
  CASE WHEN run_id IS NOT NULL AND attachments <> '[]' THEN (
    SELECT json_group_array(c.id) FROM json_each(messages.attachments) file
    JOIN tool_calls c ON c.id = json_extract(file.value, '$.id') AND c.run_id = messages.run_id
    WHERE c.name = 'fetch_webpage'
  ) END AS sourceIds,
  author_kind = 'user' AND EXISTS (SELECT 1 FROM users
    WHERE id = messages.author_id AND principal_kind = 'service') AS authorIsService,
  CASE WHEN reply_to_id IS NOT NULL THEN (
    SELECT json_object('messageId', q.id, 'authorName', q.author_name, 'text', substr(q.text, 1, 480))
    FROM messages q WHERE q.id = messages.reply_to_id AND q.conversation_id = messages.conversation_id
      AND q.sequence < messages.sequence
  ) END AS quote`;

function decode([, id, conversationId, authorKind, authorId, authorName, source, text, mentions, at, runId,
                 attachments, routeDecision, sourceIds, authorIsService, quote]: MessageRow): Message {
  const message: Message = {
    id, conversationId, authorKind, authorId, authorName, source, text, at, runId,
    mentionedBotIds: mentions === "[]" ? [] : JSON.parse(mentions) as string[],
  };
  if (sourceIds && sourceIds !== "[]") message.sourceArtifactIds = JSON.parse(sourceIds) as string[];
  if (authorIsService) message.authorSubjectKind = "service";
  if (attachments !== "[]") {
    const artifacts = JSON.parse(attachments) as ArtifactReference[];
    if (artifacts.length) message.artifacts = artifacts;
  }
  if (quote) message.replyTo = JSON.parse(quote) as MessageQuote;
  if (routeDecision) message.routing = JSON.parse(routeDecision) as GroupRouteDecision;
  return message;
}

const privateConversations = `SELECT id, bot_id AS botId FROM conversations WHERE archived_at IS NULL AND kind = 'private' AND bot_id = ?
  AND owner_id = ? AND (application_id IS NULL OR application_id = ?) ORDER BY rowid DESC`;

export class ConversationStore {
  constructor(private db: Sqlite) {}

  createPrivate(botId: string, ownerId: string, applicationId: string | null, key?: string, reuseExisting = false): Conversation {
    return this.db.transaction(() => {
      const scope = applicationId ?? "";
      if (key !== undefined) {
        const existing = this.db.get<{ id: string }>(`SELECT conversation_id AS id FROM conversation_creation_requests
          WHERE owner_id = ? AND bot_id = ? AND application_scope = ? AND request_key = ?`, ownerId, botId, scope, key);
        if (existing) return { id: existing.id, botId };
      }
      const existing = reuseExisting
        ? this.db.get<Conversation>(`${privateConversations} LIMIT 1`, botId, ownerId, applicationId) : undefined;
      const id = existing?.id ?? this.insertPrivate(botId, ownerId, applicationId);
      if (key !== undefined) {
        this.db.cached(`INSERT INTO conversation_creation_requests (owner_id, bot_id, application_scope, request_key, conversation_id)
          VALUES (?, ?, ?, ?, ?)`).run(ownerId, botId, scope, key, id);
      }
      return { id, botId };
    });
  }

  // The caller owns the transaction, including membership and any initial message.
  insertPrivate(botId: string, ownerId: string, applicationId: string | null): string {
    const id = randomUUID();
    this.db.cached(`INSERT INTO conversations (id, kind, bot_id, owner_id, application_id, workspace_id)
      VALUES (?, 'private', ?, ?, ?, (SELECT workspace_id FROM users WHERE id = ?))`)
      .run(id, botId, ownerId, applicationId, ownerId);
    this.addMember(id, "user", ownerId, "owner");
    this.addMember(id, "bot", botId);
    return id;
  }

  createGroup(name: string, ownerId: string, team?: { homeId: string; key: string }): Group {
    return this.db.transaction(() => {
      const id = randomUUID();
      this.db.cached(`INSERT INTO conversations (id, kind, name, owner_id, workspace_id)
        VALUES (?, 'group', ?, ?, (SELECT workspace_id FROM users WHERE id = ?))`).run(id, name, ownerId, ownerId);
      // Established automation and delivery foreign keys still use the group ID.
      this.db.cached("INSERT INTO groups (id) VALUES (?)").run(id);
      this.addMember(id, "user", ownerId, "owner");
      if (team) {
        this.addMember(id, "bot", team.homeId);
        this.db.run("INSERT INTO automatic_teams VALUES (?, ?, ?, ?)", id, ownerId, team.homeId, team.key);
      }
      return { id, name, ownerId };
    });
  }

  get(id: string): ConversationDetails | undefined {
    const record = this.db.get<{ id: string; kind: ConversationDetails["kind"]; ownerId: string; workspaceId: string;
      name: string | null; botId: string | null }>(`SELECT id, kind, owner_id AS ownerId, workspace_id AS workspaceId,
      name, bot_id AS botId FROM conversations WHERE id = ? AND archived_at IS NULL`, id);
    if (!record) return undefined;
    const { kind, name, botId, ...shared } = record;
    return kind === "group" ? { ...shared, kind, name: name! } : { ...shared, kind, botId: botId! };
  }

  getPrivate(id: string, userId: string, applicationId: string | null): Conversation | undefined {
    return this.db.get(`SELECT id, bot_id AS botId FROM conversations WHERE id = ? AND archived_at IS NULL AND kind = 'private'
      AND owner_id = ? AND (application_id IS NULL OR application_id = ?)`, id, userId, applicationId);
  }

  listPrivate(botId: string, userId: string, applicationId: string | null): Conversation[] {
    return this.db.all(privateConversations, botId, userId, applicationId);
  }

  privatePreviews(ids: string[], userId: string, applicationId: string | null, ownedBotsOnly = false): Map<string, string | null> {
    if (!ids.length) return new Map();
    const rows = this.db.all<{ id: string; preview: string | null }>(`
      SELECT c.id, (
        SELECT substr(m.text, 1, 96) FROM messages m
        WHERE m.conversation_id = c.id AND m.author_kind = 'user' AND m.source = 'chat' AND trim(m.text) <> ''
        ORDER BY m.sequence LIMIT 1
      ) AS preview FROM conversations c
      WHERE c.id IN (SELECT value FROM json_each(?)) AND c.kind = 'private' AND c.archived_at IS NULL AND c.owner_id = ?
        AND (c.application_id IS NULL OR c.application_id = ?)
        AND (? = 0 OR EXISTS (SELECT 1 FROM bots b WHERE b.id = c.bot_id AND b.owner_id = c.owner_id))
    `, JSON.stringify(ids), userId, applicationId, Number(ownedBotsOnly));
    return new Map(rows.map(({ id, preview }) => [id, preview?.replace(/\s+/gu, " ").trim() || null]));
  }

  listGroups(userId: string, botId?: string): Group[] {
    return this.db.all(`SELECT c.id, c.name, c.owner_id AS ownerId FROM conversations c
      JOIN conversation_members m ON m.conversation_id = c.id
      WHERE c.kind = 'group' AND c.archived_at IS NULL AND m.kind = 'user' AND m.member_id = ? AND m.left_at IS NULL
        AND (? IS NULL OR EXISTS (SELECT 1 FROM conversation_members b WHERE b.conversation_id = c.id
          AND b.kind = 'bot' AND b.member_id = ? AND b.left_at IS NULL))
      ORDER BY c.rowid`, userId, botId ?? null, botId ?? null);
  }

  addMember(conversationId: string, kind: MemberKind, id: string, role: ConversationMember["role"] = "member"): boolean {
    return this.db.cached(`INSERT INTO conversation_members (conversation_id, kind, member_id, role, joined_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (conversation_id, kind, member_id) DO UPDATE SET
      joined_at = excluded.joined_at, left_at = NULL, responsibility = NULL WHERE conversation_members.left_at IS NOT NULL`)
      .run(conversationId, kind, id, role, new Date().toISOString()).changes === 1;
  }

  removeMember(conversationId: string, kind: MemberKind, id: string): boolean {
    const removed = this.db.cached(`UPDATE conversation_members SET left_at = ?
      WHERE conversation_id = ? AND kind = ? AND member_id = ? AND left_at IS NULL`)
      .run(new Date().toISOString(), conversationId, kind, id).changes === 1;
    if (removed) this.db.eventChanged("access");
    return removed;
  }

  hasMember(conversationId: string, kind: MemberKind, id: string): boolean {
    return !!this.db.get(`SELECT 1 FROM conversation_members
      WHERE conversation_id = ? AND kind = ? AND member_id = ? AND left_at IS NULL`, conversationId, kind, id);
  }

  botIds(conversationId: string): string[] {
    return this.db.all<{ id: string }>(`SELECT member_id AS id FROM conversation_members
      WHERE conversation_id = ? AND kind = 'bot' AND left_at IS NULL ORDER BY joined_at, rowid`, conversationId).map(({ id }) => id);
  }

  botMembersBatch(conversationIds: readonly string[]): Map<string, Omit<ConversationMember, "role" | "joinedAt">[]> {
    const byConversation = new Map<string, Omit<ConversationMember, "role" | "joinedAt">[]>();
    if (!conversationIds.length) return byConversation;
    const rows = this.db.all<{ conversationId: string; kind: "bot"; id: string; name: string; hasAvatar: number }>(`
      SELECT m.conversation_id AS conversationId, m.kind, m.member_id AS id, b.name, b.avatar IS NOT NULL AS hasAvatar
      FROM conversation_members m
      LEFT JOIN bots b ON b.id = m.member_id
      WHERE m.conversation_id IN (SELECT value FROM json_each(?)) AND m.kind = 'bot' AND m.left_at IS NULL
      ORDER BY m.joined_at, m.rowid
    `, JSON.stringify(conversationIds));
    for (const { conversationId, hasAvatar, ...member } of rows) {
      const entry = { ...member, ...(hasAvatar ? { hasAvatar: true } : {}) };
      const list = byConversation.get(conversationId);
      if (list) list.push(entry);
      else byConversation.set(conversationId, [entry]);
    }
    return byConversation;
  }

  members(conversationId: string): ConversationMember[] {
    return this.db.all<Omit<ConversationMember, "hasAvatar"> & { hasAvatar: number; isService: number | null; label: string | null }>(`
      SELECT m.kind, m.member_id AS id, COALESCE(u.name, b.name) AS name, b.avatar IS NOT NULL AS hasAvatar,
        u.principal_kind = 'service' AS isService, m.responsibility AS label, m.role, m.joined_at AS joinedAt
      FROM conversation_members m
      LEFT JOIN users u ON m.kind = 'user' AND u.id = m.member_id
      LEFT JOIN bots b ON m.kind = 'bot' AND b.id = m.member_id
      WHERE m.conversation_id = ? AND m.left_at IS NULL
        AND (m.kind = 'bot' OR (u.id IS NOT NULL AND u.workspace_removed_at IS NULL)) ORDER BY m.joined_at, m.rowid
    `, conversationId).map(({ hasAvatar, isService, label, ...member }) => ({
      ...(label ? { responsibility: label } : {}),
      ...member, ...(hasAvatar ? { hasAvatar: true } : {}), ...(isService ? { subjectKind: "service" } : {}),
    }));
  }

  insert({ id = randomUUID(), conversationId, authorKind, authorId, authorName, text, mentionedBotIds = [], key = null, runId = null,
    source = "chat", artifacts = [], replyToMessageId, routing }: MessageInput): Message {
    const row = this.db.tuples<MessageRow>(`
      INSERT INTO messages (id, conversation_id, author_kind, author_id, author_name, text, mentions, at, request_key, run_id, source, attachments, reply_to_id, group_route)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${messageColumns}
    `).get(id, conversationId, authorKind, authorId, authorName, text, JSON.stringify(mentionedBotIds), new Date().toISOString(),
    key, runId, source, JSON.stringify(artifacts), replyToMessageId ?? null, routing ? JSON.stringify(routing) : null)!;
    this.db.eventChanged(`messages:${conversationId}`);
    return decode(row);
  }

  messageForKey(conversationId: string, userId: string, key: string): Message | undefined {
    const row = this.db.tuples<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? AND author_id = ? AND request_key = ?`).get(conversationId, userId, key);
    return row && decode(row);
  }

  message(conversationId: string, id: string): Message | undefined {
    const row = this.db.tuples<MessageRow>(`SELECT ${messageColumns} FROM messages WHERE conversation_id = ? AND id = ?`).get(conversationId, id);
    return row && decode(row);
  }

  replyForMessage(conversationId: string, replyToId: string): Message | undefined {
    const row = this.db.tuples<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? AND author_kind = 'bot' AND reply_to_id = ? ORDER BY sequence DESC LIMIT 1`).get(conversationId, replyToId);
    return row && decode(row);
  }

  lastMessage(conversationId: string): Message | undefined {
    const row = this.db.tuples<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? ORDER BY sequence DESC LIMIT 1`).get(conversationId);
    return row && decode(row);
  }

  replyForRun(conversationId: string, runId: string): Message | undefined {
    const row = this.db.tuples<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? AND run_id = ?`).get(conversationId, runId);
    return row && decode(row);
  }

  quotedMessage(conversationId: string, sourceId: string): MessageQuote | undefined {
    return this.db.get<MessageQuote>(`SELECT q.id AS messageId, q.author_name AS authorName, substr(q.text, 1, 4000) AS text
      FROM messages m JOIN messages q ON q.id = m.reply_to_id AND q.conversation_id = m.conversation_id AND q.sequence < m.sequence
      WHERE m.id = ? AND m.conversation_id = ?`, sourceId, conversationId);
  }

  messages(conversationId: string, after?: string): Message[] | undefined {
    const cursor = after ? this.cursor(conversationId, after) : 0;
    if (cursor === undefined) return undefined;
    return this.db.tuples<MessageRow>(`SELECT ${messageColumns} FROM messages WHERE conversation_id = ?
      AND sequence > ? ORDER BY sequence LIMIT 100`).all(conversationId, cursor).map(decode);
  }

  page(conversationId: string, before?: string) {
    const cursor = before ? this.cursor(conversationId, before) : null;
    if (cursor === undefined) return undefined;
    const rows = this.db.tuples<MessageRow>(`
      SELECT ${messageColumns} FROM messages WHERE conversation_id = ?
      ${cursor === null ? "" : "AND sequence < ?"} ORDER BY sequence DESC LIMIT 61
    `).all(conversationId, ...(cursor === null ? [] : [cursor]));
    const messages = new Array<Message>(Math.min(rows.length, 60));
    for (let i = 0; i < messages.length; i++) messages[messages.length - 1 - i] = decode(rows[i]!);
    const eventCursor = cursor === null ? rows[0]?.[0] ?? 0 : this.latest(conversationId);
    return { messages, eventCursor, before: rows.length > 60 ? messages[0].id : null };
  }

  // Same-round replies can arrive after the human message. Never include a
  // later user turn, a private delegation summary or a reply to another turn.
  roundReplies(conversationId: string, originId: string): Message[] {
    return this.db.tuples<MessageRow>(`
      SELECT ${messageColumns} FROM messages WHERE conversation_id = ? AND author_kind = 'bot'
      AND reply_to_id = ? AND source = 'chat' AND text != ''
      ORDER BY sequence DESC LIMIT 8
    `).all(conversationId, originId).map(decode).reverse();
  }

  before(conversationId: string, messageId: string, afterSequence = 0): Message[] {
    return this.db.tuples<MessageRow>(`
      SELECT ${messageColumns} FROM messages WHERE conversation_id = ? AND text != ''
      AND sequence > ? AND sequence < (SELECT sequence FROM messages WHERE id = ? AND conversation_id = ?)
      ORDER BY sequence DESC LIMIT 32
    `).all(conversationId, afterSequence, messageId, conversationId).map(decode);
  }

  eventsAfter(conversationId: string, cursor: number): MessageEvent[] {
    return this.db.tuples<MessageRow>(`SELECT ${messageColumns} FROM messages
      WHERE conversation_id = ? AND sequence > ? ORDER BY sequence LIMIT 100`).all(conversationId, cursor)
      .map(row => {
        const message = decode(row);
        return { id: row[0], at: message.at, conversationId, type: "conversation.message.created", message };
      });
  }

  private cursor(conversationId: string, messageId: string): number | undefined {
    return this.db.get<{ cursor: number }>(`SELECT sequence AS cursor FROM messages WHERE conversation_id = ? AND id = ?`,
      conversationId, messageId)?.cursor;
  }

  private latest(conversationId: string): number {
    return this.db.get<{ cursor: number }>("SELECT COALESCE(MAX(sequence), 0) AS cursor FROM messages WHERE conversation_id = ?", conversationId)!.cursor;
  }
}
