import { optional, schema, version as schemaVersion } from "./sqlite-schema.js";
import { groupSettingColumns } from "./baseline.js";
import { indexTerms } from "@hyperbot/memory-sqlite";
import { DatabaseSync, type DatabaseSyncOptions, type StatementSync } from "node:sqlite";
import { EventUpdates, type EventTopic, type EventTransport } from "@hyperbot/events";

type SqlValue = string | number | null;
const maxCachedStatements = 512;

function missingFeature(error: unknown) {
  const match = error instanceof Error && /^no such table: (?:main\.)?(\w+)$/.exec(error.message);
  return match ? optional.get(match[1]!) : undefined;
}

export class Sqlite extends DatabaseSync {
  readonly eventUpdates: EventUpdates;
  private readonly readOnly: boolean;
  private pendingEvents?: Set<EventTopic>;
  private committedActions?: (() => void)[];
  private readonly statements = new Map<string, StatementSync>();

  constructor(path: ConstructorParameters<typeof DatabaseSync>[0], options: DatabaseSyncOptions = {}, transport?: EventTransport) {
    super(path, options);
    this.readOnly = !!options?.readOnly;
    this.function("memory_terms", { deterministic: true }, value => indexTerms(String(value)).join(" "));
    this.function("chat_terms", { deterministic: true }, value => chatTerms(String(value)).join(" "));
    this.eventUpdates = new EventUpdates(transport);
  }

  hasTable(name: string) {
    return !!this.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", name);
  }

  // SQLite resolves table names while compiling. Only retry compilation, never
  // a statement that has run or an exec() batch with possible side effects.
  override prepare(sql: string, options?: Parameters<DatabaseSync["prepare"]>[1]): StatementSync {
    try { return super.prepare(sql, options); }
    catch (error) {
      let feature = missingFeature(error);
      if (!feature || this.readOnly || super.prepare("PRAGMA user_version").get()?.user_version !== schemaVersion) throw error;
      const installed = new Set<string>();
      super.exec("SAVEPOINT install_feature");
      try {
        for (;;) {
          installed.add(feature);
          super.exec(schema[feature]);
          let stmt: StatementSync;
          try { stmt = super.prepare(sql, options); }
          catch (next) {
            feature = missingFeature(next);
            if (!feature || installed.has(feature)) throw next;
            continue;
          }
          super.exec("RELEASE install_feature");
          return stmt;
        }
      } catch (failure) {
        super.exec("ROLLBACK TO install_feature; RELEASE install_feature");
        throw failure;
      }
    }
  }

  cached(sql: string): StatementSync {
    return this.statement(sql, false);
  }

  // Result mode belongs to the statement. Keep both shapes in the same bounded
  // cache, without changing a statement already handed to an object reader.
  tuples<Row extends unknown[]>(sql: string) {
    return this.statement(sql, true) as unknown as {
      get(...values: SqlValue[]): Row | undefined;
      all(...values: SqlValue[]): Row[];
    };
  }

  iterate<Row>(sql: string, ...values: SqlValue[]) {
    return this.cached(sql).iterate(...values) as unknown as Iterable<Row>;
  }

  private statement(sql: string, arrays: boolean): StatementSync {
    const key = arrays ? "\0" + sql : sql;
    const hit = this.statements.get(key);
    if (hit) {
      if (this.statements.size >= maxCachedStatements) {
        this.statements.delete(key);
        this.statements.set(key, hit);
      }
      return hit;
    }
    const stmt = this.prepare(sql);
    if (arrays) stmt.setReturnArrays(true);
    if (this.statements.size >= maxCachedStatements) {
      const oldest = this.statements.keys().next().value;
      if (oldest !== undefined) this.statements.delete(oldest);
    }
    this.statements.set(key, stmt);
    return stmt;
  }

  override exec(sql: string): void {
    this.statements.clear();
    super.exec(sql);
  }

  override close(): void {
    this.statements.clear();
    super.close();
  }

  eventChanged(topic: EventTopic): void {
    if (this.pendingEvents) this.pendingEvents.add(topic);
    else this.eventUpdates.notify(topic);
  }

  afterCommit(action: () => void): void {
    if (this.committedActions) this.committedActions.push(action);
    else action();
  }

  get<T>(sql: string, ...values: SqlValue[]): T | undefined {
    return this.cached(sql).get(...values) as T | undefined;
  }

  all<T>(sql: string, ...values: SqlValue[]): T[] {
    return this.cached(sql).all(...values) as T[];
  }

  run(sql: string, ...values: SqlValue[]) {
    return this.cached(sql).run(...values);
  }

  transaction<T>(action: () => T): T {
    this.cached("BEGIN IMMEDIATE").run();
    const pending = new Set<EventTopic>();
    const actions: (() => void)[] = [];
    this.pendingEvents = pending;
    this.committedActions = actions;
    let result: T;
    try {
      result = action();
      this.cached("COMMIT").run();
    } catch (error) {
      this.cached("ROLLBACK").run();
      this.statements.clear();
      throw error;
    } finally {
      this.pendingEvents = undefined;
      this.committedActions = undefined;
    }
    for (const action of actions) action();
    for (const topic of pending) this.eventUpdates.notify(topic);
    return result;
  }
}

export function migrateSubagents(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS subagent_tasks (
      child_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      root_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('spawn','fork')),
      role TEXT NOT NULL CHECK(role IN ('research','review')), wait_call TEXT UNIQUE,
      UNIQUE(root_id, attempt, name)
    ) STRICT;
    PRAGMA user_version = 70;
  `));
}

export function migrateMemoryIndex(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(terms, content='', contentless_delete=1);
    CREATE TRIGGER IF NOT EXISTS memory_fts_add AFTER INSERT ON memories WHEN new.deleted_at IS NULL BEGIN
      INSERT INTO memory_fts(rowid, terms) VALUES(new.rowid, memory_terms(new.text || ' ' || new.tags));
    END;
    CREATE TRIGGER IF NOT EXISTS memory_fts_edit AFTER UPDATE ON memories BEGIN
      DELETE FROM memory_fts WHERE rowid = old.rowid;
      INSERT INTO memory_fts(rowid, terms) SELECT new.rowid, memory_terms(new.text || ' ' || new.tags) WHERE new.deleted_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON memories BEGIN
      DELETE FROM memory_fts WHERE rowid = old.rowid;
    END;
    CREATE TABLE IF NOT EXISTS memory_index_progress(cursor INTEGER NOT NULL);
    INSERT INTO memory_index_progress SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM memory_index_progress);
    PRAGMA user_version = 71;
  `));
}

export function migrateMemoryExpiry(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('memories') WHERE name = 'expires_at'")) {
      db.exec("ALTER TABLE memories ADD COLUMN expires_at TEXT");
    }
    db.exec("PRAGMA user_version = 72");
  });
}

export function migrateWebhookConditions(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('webhooks') WHERE name = 'match_condition'")) {
      db.exec("ALTER TABLE webhooks ADD COLUMN match_condition TEXT");
    }
    db.exec("PRAGMA user_version = 73");
  });
}

// Declare the final columns when creating a table. Existing stores still
// receive the same columns through the guarded ALTERs below.
const audienceColumn = "audience TEXT CHECK(audience IS NULL OR json_valid(audience))";
const captureColumns = ["capture_after INTEGER NOT NULL DEFAULT 0", "capture_after_event INTEGER NOT NULL DEFAULT 0"];

export function migrateOwnerMemory(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS owner_memory (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, app TEXT NOT NULL,
      capture INTEGER CHECK(capture IN (0,1)), preference TEXT NOT NULL DEFAULT '', ${audienceColumn}, ${captureColumns.join(", ")}, PRIMARY KEY(user_id, app)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS bot_capture_exclusions (
      bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id) ON DELETE CASCADE
    ) STRICT;
    PRAGMA user_version = 74;
  `));
}

export function migrateLocations(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS location_grants (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      data TEXT NOT NULL, PRIMARY KEY(user_id, app, bot_id)
    ) STRICT;
    PRAGMA user_version = 75;
  `));
}

export function migrateMemoryPolicy(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS bot_memory_policy (
      bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
      personal INTEGER NOT NULL DEFAULT 0 CHECK(personal IN (0,1))
    ) STRICT;
    PRAGMA user_version = 76;
  `));
}

export function migratePreferenceAudience(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('owner_memory') WHERE name = 'audience'")) {
      db.exec(`ALTER TABLE owner_memory ADD COLUMN ${audienceColumn}`);
    }
    db.exec("PRAGMA user_version = 77");
  });
}

export function migrateHistoryProgress(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS history_progress (
      conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      data TEXT NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    PRAGMA user_version = 78;
  `));
}

export function migrateScheduleChecks(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_checks (
      schedule_id TEXT PRIMARY KEY NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      reads TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '',
      checks INTEGER NOT NULL DEFAULT 0, wakes INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    PRAGMA user_version = 79;
  `));
}

// SQLite requires a table rebuild to extend a CHECK constraint. Keep row order
// for trajectory replay and leave referencing actions and images in place.
export function migrateSkippedTools(db: Sqlite): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      // A partial restore can leave this table ahead of user_version.
      // Rebuilding it with the v80 layout would discard newer columns.
      const table = db.get<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'tool_calls'");
      if (table?.sql.includes("'skipped'")) {
        db.exec("PRAGMA user_version = 80");
        return;
      }
      const owned = db.all<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE tbl_name = 'tool_calls'
        AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY rowid`);
      db.exec(`CREATE TABLE updated_calls (
        id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
        continuation TEXT NOT NULL, interrupt_id TEXT NOT NULL, model_call_id TEXT NOT NULL, name TEXT NOT NULL,
        version TEXT NOT NULL, parameters TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready', 'pending',
        'executing', 'complete', 'denied', 'failed', 'unknown', 'skipped')), content TEXT, binding TEXT,
        attempt INTEGER NOT NULL CHECK (attempt >= 0), effect TEXT CHECK (effect IN ('read', 'write', 'user_input',
        'desktop', 'handoff')), host_approval INTEGER NOT NULL DEFAULT 0 CHECK(host_approval IN (0, 1)),
        memory_refs TEXT CHECK(json_valid(memory_refs)), UNIQUE (run_id, attempt, interrupt_id), UNIQUE (run_id, attempt,
        model_call_id) ) STRICT;
        INSERT INTO updated_calls SELECT * FROM tool_calls ORDER BY rowid;
        DROP TABLE tool_calls;
        ALTER TABLE updated_calls RENAME TO tool_calls;`);
      for (const { sql } of owned) db.exec(sql);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Broken references during tool call upgrade");
      db.exec("PRAGMA user_version = 80");
    });
  } finally { db.exec("PRAGMA foreign_keys = ON"); }
}

export function migrateSpecialistLinks(db: Sqlite): void {
  db.transaction(() => db.exec(`
    DROP INDEX runs_by_parent;
    CREATE UNIQUE INDEX runs_by_parent ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL AND group_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS runs_by_coordinator ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
    UPDATE runs SET parent_run_id = (SELECT root_id FROM subagent_tasks WHERE child_id = runs.id)
      WHERE id IN (SELECT child_id FROM subagent_tasks);
    UPDATE subagent_tasks AS s SET wait_call = (
      SELECT c.id FROM tool_calls c WHERE c.run_id = s.root_id AND c.attempt = s.attempt
        AND c.name = 'wait_agent' AND c.status = 'complete'
        AND CASE WHEN json_valid(c.content) THEN json_extract(c.content, '$.id') END = s.child_id
        ORDER BY c.rowid DESC LIMIT 1
    ) WHERE wait_call IS NULL;
    PRAGMA user_version = 81;
  `));
}

export function migrateTimeZones(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS bot_time_zones (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      zone TEXT NOT NULL, PRIMARY KEY(user_id, app, bot_id)
    ) STRICT;
    PRAGMA user_version = 82;
  `));
}

export function migrateApprovalRules(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS approval_modes (
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('manual','auto_review')),
      PRIMARY KEY(bot_id,user_id,app)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS approval_rules (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app TEXT NOT NULL, tool TEXT NOT NULL, fingerprint TEXT NOT NULL,
      effect TEXT NOT NULL CHECK(effect IN ('ask_first','never_ask')),
      UNIQUE(bot_id,user_id,app,tool,fingerprint,effect)
    ) STRICT;
    PRAGMA user_version = 83;
  `));
}

export function migrateChatArchives(db: Sqlite): void {
  db.transaction(() => {
    for (const table of ["bots", "conversations"]) {
      if (!db.get("SELECT 1 FROM pragma_table_info(?) WHERE name = 'archived_at'", table)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN archived_at TEXT`);
      }
    }
    db.exec("PRAGMA user_version = 84");
  });
}

export function migrateLocalHarnesses(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('bots') WHERE name = 'harness_id'")) {
      db.exec("ALTER TABLE bots ADD COLUMN harness_id TEXT");
    }
    db.exec("PRAGMA user_version = 85");
  });
}

export function migrateHarnessSessions(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS harness_sessions (
      scope TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, data TEXT NOT NULL
    );
    PRAGMA user_version = 86;
  `));
}

export function migrateConnectorCredentials(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_credentials (
      connection_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_accounts(id) ON DELETE CASCADE,
      sealed TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 87;
  `));
}

export function migrateRunOriginIndex(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE INDEX IF NOT EXISTS runs_by_origin_message ON runs(origin_message_id);
    PRAGMA user_version = 88;
  `));
}

export function migrateConnectorIdentity(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('connector_accounts') WHERE name = 'account_label'")) {
      db.exec("ALTER TABLE connector_accounts ADD COLUMN account_label TEXT");
    }
    if (!db.get("SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'connector_source'")) {
      db.exec("ALTER TABLE tool_calls ADD COLUMN connector_source TEXT");
    }
    db.exec("PRAGMA user_version = 89");
  });
}

export function migrateAutomaticTeams(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS automatic_teams (
      group_id TEXT PRIMARY KEY NOT NULL REFERENCES groups(id),
      owner_id TEXT NOT NULL REFERENCES users(id),
      home_id TEXT NOT NULL REFERENCES bots(id),
      request_key TEXT NOT NULL,
      UNIQUE(owner_id, request_key)
    );
    CREATE TABLE IF NOT EXISTS automatic_teammates (
      owner_id TEXT NOT NULL REFERENCES users(id),
      home_id TEXT NOT NULL REFERENCES bots(id),
      capability TEXT NOT NULL,
      bot_id TEXT UNIQUE NOT NULL REFERENCES bots(id),
      PRIMARY KEY(owner_id, home_id, capability)
    );
    PRAGMA user_version = 90;
  `));
}

export function migrateManagedRoles(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS managed_roles (
      bot_id TEXT PRIMARY KEY NOT NULL REFERENCES automatic_teammates(bot_id),
      description TEXT NOT NULL, capabilities TEXT NOT NULL, requested_tools TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 91;
  `));
}

export function migrateProjectSessions(db: Sqlite): void {
  // agent_requests references these IDs. Preserve every legacy binding and
  // validate references before committing the replacement uniqueness constraint.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      if (!db.get("SELECT 1 FROM pragma_table_info('bot_sessions') WHERE name = 'project'")) {
        db.exec(`CREATE TABLE scoped_sessions (
          id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
          bot_id TEXT NOT NULL REFERENCES bots(id), project TEXT NOT NULL DEFAULT '',
          UNIQUE (conversation_id, bot_id, project)
        ) STRICT;
        INSERT INTO scoped_sessions (id, conversation_id, bot_id) SELECT id, conversation_id, bot_id FROM bot_sessions;
        DROP TABLE bot_sessions;
        ALTER TABLE scoped_sessions RENAME TO bot_sessions;`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS project_turns (
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
        session_id TEXT NOT NULL REFERENCES bot_sessions(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_history ON project_turns(session_id);`);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Broken references during project session upgrade");
      db.exec("PRAGMA user_version = 92");
    });
  } finally { db.exec("PRAGMA foreign_keys = ON"); }
}

export function migrateGroupSettings(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('groups') WHERE name = 'original_name'")) {
      db.exec(`CREATE TABLE IF NOT EXISTS group_settings (
        group_id TEXT PRIMARY KEY NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        learning_enabled INTEGER NOT NULL DEFAULT 1 CHECK(learning_enabled IN (0, 1)),
        resume_after INTEGER NOT NULL DEFAULT 0
      ) STRICT`);
    }
    db.exec("PRAGMA user_version = 93");
  });
}

export function migrateCaptureBoundaries(db: Sqlite): void {
  db.transaction(() => {
    for (const table of ["bot_memory_policy", "owner_memory"]) {
      if (!db.get(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'capture_after'`)) {
        for (const column of captureColumns) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      }
    }
    if (!db.get("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'capture_allowed'")) {
      db.exec("ALTER TABLE runs ADD COLUMN capture_allowed INTEGER NOT NULL DEFAULT 1 CHECK(capture_allowed IN (0, 1))");
    }
    db.exec("PRAGMA user_version = 94");
  });
}

function chatTerms(value: string) {
  return [...new Set([...indexTerms(value), ...(value.match(/\p{Script=Han}/gu) ?? [])])];
}

export function chatMatch(value: string, any = false) {
  const tokens = indexTerms(value);
  return (tokens.length ? tokens : chatTerms(value)).slice(0, 64)
    .map(t => '"' + t.replaceAll('"', '""') + '"' + (/^\d+$/.test(t) ? "" : "*")).join(any ? " OR " : " AND ");
}

// Index only published messages. Tool evidence on private replies is limited to
// registered names and lifecycle states, never arguments, output or hidden notes.
export function migrateChatIndex(db: Sqlite) {
  const columns = (m: string) => `${m}.sequence, ${m}.text, chat_terms(${m}.text), CASE WHEN ${m}.run_id IS NOT NULL THEN (
    SELECT chat_terms(group_concat(c.name || ' ' || c.status, ' ')) FROM tool_calls c JOIN runs r ON r.id = c.run_id
    WHERE r.id = ${m}.run_id AND r.group_id IS NULL AND c.attempt = r.execution_attempt
  ) END`;
  db.transaction(() => {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chat_fts USING fts5(body, terms, tools, content='', contentless_delete=1);
      CREATE TRIGGER IF NOT EXISTS chat_add AFTER INSERT ON messages BEGIN
        INSERT INTO chat_fts(rowid,body,terms,tools) SELECT ${columns("new")};
      END;
      CREATE TRIGGER IF NOT EXISTS chat_edit AFTER UPDATE OF text,run_id ON messages BEGIN
        DELETE FROM chat_fts WHERE rowid = old.sequence;
        INSERT INTO chat_fts(rowid,body,terms,tools) SELECT ${columns("new")};
      END;
      CREATE TRIGGER IF NOT EXISTS chat_remove AFTER DELETE ON messages BEGIN
        DELETE FROM chat_fts WHERE rowid = old.sequence;
      END;`);
    const add = db.prepare(`INSERT OR REPLACE INTO chat_fts(rowid,body,terms,tools)
      SELECT ${columns("m")} FROM messages m WHERE m.sequence > ? ORDER BY m.sequence LIMIT 500`);
    let cursor = 0;
    while (add.run(cursor).changes === 500) {
      cursor = db.get<{ id: number }>("SELECT max(rowid) AS id FROM chat_fts")!.id;
    }
    db.exec("PRAGMA user_version = 95");
  });
}

export function migrateOwnerAutoApproval(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS owner_auto_approvals (
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app TEXT NOT NULL, after_sequence INTEGER NOT NULL,
      PRIMARY KEY(bot_id,user_id,app)
    ) STRICT;
    PRAGMA user_version = 96;
  `));
}

export function migratePrivateReplyWaits(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS private_reply_waits (
      call_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
      recipient_run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS private_reply_target ON private_reply_waits(recipient_run);
    PRAGMA user_version = 97;
  `));
}

// Extend the media type CHECK without changing stored receipts or their row order.
export function migrateSvgArtifacts(db: Sqlite): void {
  if (db.get("SELECT 1 FROM pragma_table_info('artifacts') WHERE name = 'sha256'")) {
    db.exec("PRAGMA user_version = 98");
    return;
  }
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      const owned = db.all<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE tbl_name = 'artifacts'
        AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY rowid`);
      db.exec(`CREATE TABLE updated_artifacts (
        id TEXT PRIMARY KEY NOT NULL, run_id TEXT REFERENCES runs(id), name TEXT NOT NULL,
        media_type TEXT NOT NULL CHECK (media_type IN ('text/plain', 'text/markdown', 'application/octet-stream',
          'image/png', 'image/jpeg', 'image/webp', 'image/svg+xml')),
        size INTEGER NOT NULL, created_at TEXT NOT NULL,
        published INTEGER NOT NULL CHECK (published IN (0, 1)) DEFAULT 0,
        intermediate INTEGER NOT NULL DEFAULT 0 CHECK (intermediate IN (0, 1))) STRICT;
        INSERT INTO updated_artifacts(rowid, id, run_id, name, media_type, size, created_at, published, intermediate)
          SELECT rowid, id, run_id, name, media_type, size, created_at, published, intermediate FROM artifacts;
        DROP TABLE artifacts;
        ALTER TABLE updated_artifacts RENAME TO artifacts;`);
      for (const { sql } of owned) db.exec(sql);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Broken references during artifact upgrade");
      db.exec("PRAGMA user_version = 98");
    });
  } finally { db.exec("PRAGMA foreign_keys = ON"); }
}

export function migrateScheduleApps(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_apps (
      id TEXT PRIMARY KEY NOT NULL,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      toolkit TEXT NOT NULL, connection_id TEXT NOT NULL,
      UNIQUE(schedule_id, toolkit)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS schedule_run_apps (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL REFERENCES schedule_apps(id) ON DELETE CASCADE,
      PRIMARY KEY(run_id, grant_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS schedule_run_grant ON schedule_run_apps(grant_id);
    PRAGMA user_version = 99;
  `));
}

export function migrateGroupReplies(db: Sqlite): void {
  db.transaction(() => {
    if (db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'group_settings'")
        && !db.get("SELECT 1 FROM pragma_table_info('group_settings') WHERE name = 'mentions_only'"))
      db.exec("ALTER TABLE group_settings ADD COLUMN mentions_only INTEGER NOT NULL DEFAULT 0 CHECK(mentions_only IN (0,1))");
    if (!db.get("SELECT 1 FROM pragma_table_info('conversation_members') WHERE name = 'responsibility'"))
      db.exec("ALTER TABLE conversation_members ADD COLUMN responsibility TEXT");
    db.exec("PRAGMA user_version = 100");
  });
}

// Search reads the source rows after matching rowids. Preserve the original
// indexed terms (including tool names at publication) even if tools changed.
function compactSearch(db: Sqlite, table: "chat_fts" | "memory_fts") {
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE name = ?", table + "_content")) return;
  const columns = table === "chat_fts" ? "body, terms, tools" : "terms";
  const triggers = table === "chat_fts" ? ["chat_add", "chat_edit", "chat_remove"]
    : ["memory_fts_add", "memory_fts_edit", "memory_fts_delete"];
  const definitions = triggers.map(name => db.get<{ sql: string }>(
    "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?", name)!.sql);
  for (const name of triggers) db.exec(`DROP TRIGGER ${name}`);
  db.exec(`
    ALTER TABLE ${table} RENAME TO old_${table};
    CREATE VIRTUAL TABLE ${table} USING fts5(${columns}, content='', contentless_delete=1);
    INSERT INTO ${table}(rowid, ${columns}) SELECT rowid, ${columns} FROM old_${table};
    DROP TABLE old_${table};
  `);
  for (const sql of definitions) db.exec(sql);
}

export function migrateCompactState(db: Sqlite): void {
  db.transaction(() => {
    // NULL inherits the existing policy. Explicit exclusion takes precedence over opt-in.
    if (!db.get("SELECT 1 FROM pragma_table_info('bot_memory_policy') WHERE name = 'capture_override'")) {
      db.exec(`
        ALTER TABLE bot_memory_policy ADD COLUMN capture_override INTEGER CHECK(capture_override IN (0,1));
        INSERT INTO bot_memory_policy(bot_id, capture_override)
          SELECT bot_id, 1 FROM bot_memory_capture WHERE 1
          ON CONFLICT(bot_id) DO UPDATE SET capture_override = 1;
        INSERT INTO bot_memory_policy(bot_id, capture_override)
          SELECT bot_id, 0 FROM bot_capture_exclusions WHERE 1
          ON CONFLICT(bot_id) DO UPDATE SET capture_override = 0;
      `);
    }
    if (!db.get("SELECT 1 FROM pragma_table_info('groups') WHERE name = 'original_name'")) {
      for (const column of groupSettingColumns) db.exec(`ALTER TABLE groups ADD COLUMN ${column}`);
    }
    if (db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'group_settings'")) {
      db.exec(`
        UPDATE groups SET (original_name, learning_enabled, resume_after, mentions_only) =
          (SELECT original_name, learning_enabled, resume_after, mentions_only FROM group_settings WHERE group_id = groups.id)
          WHERE id IN (SELECT group_id FROM group_settings);
      `);
    }
    db.exec(`
      DROP TABLE IF EXISTS bot_memory_capture;
      DROP TABLE IF EXISTS bot_capture_exclusions;
      DROP TABLE IF EXISTS group_settings;
    `);
    if (!db.get("SELECT 1 FROM pragma_table_info('run_leases') WHERE name = 'undispatched'")) {
      db.exec(`
        ALTER TABLE run_leases ADD COLUMN undispatched INTEGER NOT NULL DEFAULT 0 CHECK(undispatched IN (0,1));
        UPDATE run_leases SET undispatched = 1 WHERE id IN (SELECT lease_id FROM undispatched_run_leases);
        DROP TABLE undispatched_run_leases;
      `);
    }
    if (!db.get("SELECT 1 FROM sqlite_schema WHERE name = 'run_retries'")) {
      db.exec(`
        CREATE TABLE run_retries (
          run_id TEXT NOT NULL REFERENCES runs(id),
          kind TEXT NOT NULL CHECK(kind IN ('handoff', 'automation')),
          request_key TEXT NOT NULL,
          PRIMARY KEY(run_id, kind, request_key)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO run_retries SELECT run_id, 'handoff', request_key FROM handoff_retries;
        INSERT INTO run_retries SELECT run_id, 'automation', request_key FROM automation_retries;
        DROP TABLE handoff_retries;
        DROP TABLE automation_retries;
      `);
    }
    // Messages have globally unique IDs. Keep the origin lookup for pages.
    // For a group turn, either index must seek the origin, even when the
    // planner has no statistics and the group has a long history.
    db.exec(`
      DROP INDEX IF EXISTS runs_by_conversation_origin;
      DROP INDEX IF EXISTS runs_by_group;
      CREATE INDEX runs_by_group ON runs(group_id, origin_message_id) WHERE group_id IS NOT NULL;
    `);
    compactSearch(db, "memory_fts");
    compactSearch(db, "chat_fts");
    db.exec("PRAGMA user_version = 101");
  });
}

export function migrateReceipts(db: Sqlite): void {
  db.transaction(() => {
    for (const [table, column, type, source, key, value] of [
      ["artifacts", "sha256", "TEXT", "artifact_digests", "artifact_id", "sha256"],
      ["connector_accounts", "revocation_confirmed_at", "TEXT", "connector_revocation_receipts", "connection_id", "confirmed_at"],
      ["connector_triggers", "disable_confirmed_at", "TEXT", "connector_trigger_disable_receipts", "trigger_id", "confirmed_at"],
      ["connector_triggers", "rebound_at", "INTEGER", "connector_trigger_rebindings", "trigger_id", "rebound_at"],
    ] as const) {
      if (db.get("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, column)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type};
        UPDATE ${table} SET ${column} = src.${value} FROM ${source} src WHERE ${table}.id = src.${key};
        DROP TABLE ${source};`);
    }
    db.exec("PRAGMA user_version = 102");
  });
}

export function migrateReplyOptions(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'reply_options'")) {
      db.exec("ALTER TABLE messages ADD COLUMN reply_options TEXT CHECK(reply_options IS NULL OR json_valid(reply_options))");
    }
    db.exec("PRAGMA user_version = 103");
  });
}

export function migrateAbout(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('bots') WHERE name = 'auto_about'"))
      db.exec("ALTER TABLE bots ADD COLUMN auto_about INTEGER NOT NULL DEFAULT 0 CHECK(auto_about IN (0, 1))");
    if (!db.get("SELECT 1 FROM pragma_table_info('bot_profile_revisions') WHERE name = 'learned_about'"))
      db.exec("ALTER TABLE bot_profile_revisions ADD COLUMN learned_about TEXT");
    db.exec("PRAGMA user_version = 104");
  });
}
