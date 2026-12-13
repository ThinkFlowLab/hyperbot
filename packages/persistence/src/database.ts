import { indexTerms } from "@hyperbot/memory-sqlite";
import { DatabaseSync, type DatabaseSyncOptions } from "node:sqlite";
import { EventUpdates, type EventTopic, type EventTransport } from "@hyperbot/events";

type SqlValue = string | number | null;

export class Sqlite extends DatabaseSync {
  readonly eventUpdates: EventUpdates;
  private pendingEvents?: Set<EventTopic>;
  private committedActions?: (() => void)[];

  constructor(path: ConstructorParameters<typeof DatabaseSync>[0], options: DatabaseSyncOptions = {}, transport?: EventTransport) {
    super(path, options);
    this.function("memory_terms", { deterministic: true }, value => indexTerms(String(value)).join(" "));
    this.eventUpdates = new EventUpdates(transport);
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
    return this.prepare(sql).get(...values) as T | undefined;
  }

  all<T>(sql: string, ...values: SqlValue[]): T[] {
    return this.prepare(sql).all(...values) as T[];
  }

  transaction<T>(action: () => T): T {
    this.exec("BEGIN IMMEDIATE");
    const pending = new Set<EventTopic>();
    const actions: (() => void)[] = [];
    this.pendingEvents = pending;
    this.committedActions = actions;
    let result: T;
    try {
      result = action();
      this.exec("COMMIT");
    } catch (error) {
      this.exec("ROLLBACK");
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

export function migrateTaskIntermediates(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('artifacts') WHERE name = 'intermediate'")) {
      db.exec("ALTER TABLE artifacts ADD COLUMN intermediate INTEGER NOT NULL DEFAULT 0 CHECK(intermediate IN (0, 1))");
    }
    db.exec("PRAGMA user_version = 63");
  });
}

export function migrateStepTiming(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS step_timing (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('model','tool','worker_reconnect')),
      step_id TEXT NOT NULL, started_ms INTEGER NOT NULL, finished_ms INTEGER,
      PRIMARY KEY(run_id, kind, step_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS time_tool_start AFTER UPDATE OF status ON tool_calls
      WHEN NEW.status = 'executing' AND OLD.status = 'ready' BEGIN
      INSERT INTO step_timing VALUES (NEW.run_id, 'tool', NEW.id, CAST(unixepoch('subsec')*1000 AS INTEGER), NULL);
    END;
    CREATE TRIGGER IF NOT EXISTS time_tool_finish AFTER UPDATE OF status ON tool_calls
      WHEN OLD.status = 'executing' AND NEW.status <> 'executing' BEGIN
      UPDATE step_timing SET finished_ms = CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE run_id = NEW.run_id AND kind = 'tool' AND step_id = NEW.id;
    END;
    PRAGMA user_version = 64;
  `));
}

export function migrateExecutionEvents(db: Sqlite): void {
  db.transaction(() => {
    const initialized = db.get("SELECT 1 FROM sqlite_schema WHERE name = 'run_execution_events' AND type = 'table'");
    db.exec(`
    CREATE TABLE IF NOT EXISTS run_execution_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      at TEXT NOT NULL,
      detail TEXT NOT NULL CHECK(json_valid(detail))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS run_execution_events_by_run ON run_execution_events(run_id, id);
    `);
    if (!initialized) db.exec(`
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
      SELECT run_id, COALESCE(json_extract(payload, '$.attempt'), 0), at,
        json_patch(json_object('type', kind, 'state', state),
          json_object('error', json_extract(payload, '$.error'), 'failureStage', json_extract(payload, '$.failureStage')))
      FROM events WHERE kind = 'run.state_changed' ORDER BY id;
    `);
    db.exec(`
    CREATE TRIGGER IF NOT EXISTS execution_event_run_state AFTER INSERT ON events
      WHEN NEW.kind = 'run.state_changed' BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, COALESCE(json_extract(NEW.payload, '$.attempt'), 0), NEW.at,
            json_patch(json_object('type', NEW.kind, 'state', NEW.state),
              json_object('error', json_extract(NEW.payload, '$.error'), 'failureStage', json_extract(NEW.payload, '$.failureStage'))));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_tool_offer AFTER INSERT ON tool_calls BEGIN
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
        VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('type', 'tool.state_changed', 'callId', NEW.id, 'modelToolCallId', NEW.model_call_id,
            'name', NEW.name, 'status', NEW.status));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_tool_state AFTER UPDATE OF status ON tool_calls
      WHEN OLD.status <> NEW.status BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            json_object('type', 'tool.state_changed', 'callId', NEW.id, 'modelToolCallId', NEW.model_call_id,
              'name', NEW.name, 'status', NEW.status));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_model_call AFTER INSERT ON agent_model_calls
      WHEN NEW.purpose <> 'memory_capture' BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', NEW.started_at / 1000.0, 'unixepoch'),
            json_object('type', CASE NEW.denied WHEN 1 THEN 'model.call_denied' ELSE 'model.call_started' END,
              'executionId', NEW.execution_id, 'callId', NEW.call_id, 'modelId', NEW.model_id, 'purpose', NEW.purpose));
    END;
    CREATE TRIGGER IF NOT EXISTS execution_event_model_usage AFTER UPDATE OF usage ON agent_model_calls
      WHEN OLD.usage IS NULL AND NEW.usage IS NOT NULL AND NEW.purpose <> 'memory_capture' BEGIN
        INSERT INTO run_execution_events(run_id, attempt, at, detail)
          VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            json_object('type', 'model.usage_reported', 'executionId', NEW.execution_id, 'callId', NEW.call_id,
              'purpose', NEW.purpose, 'usage', json(CASE json_extract(NEW.usage, '$.status') WHEN 'known' THEN
                json_object('status', 'known', 'inputTokens', json_extract(NEW.usage, '$.input_tokens'),
                  'outputTokens', json_extract(NEW.usage, '$.output_tokens'))
                ELSE json_object('status', 'unknown') END)));
    END;
    PRAGMA user_version = 65;
    `);
  });
}

export function migrateHostExecutions(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS host_executions (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL, profile_version TEXT NOT NULL,
      route_version TEXT,
      request TEXT NOT NULL CHECK(json_valid(request))
    ) STRICT;
    PRAGMA user_version = 66;
  `));
}

export function migrateHostToolWaits(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'host_approval'")) {
      db.exec("ALTER TABLE tool_calls ADD COLUMN host_approval INTEGER NOT NULL DEFAULT 0 CHECK(host_approval IN (0, 1))");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_tool_waits (
        call_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES host_executions(run_id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('approval', 'job', 'child')),
        reference TEXT NOT NULL, expires_at INTEGER NOT NULL,
        child_run_id TEXT UNIQUE REFERENCES host_executions(run_id),
        resolution_hash TEXT, cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0, 1))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS host_tool_waits_run ON host_tool_waits(run_id, attempt)
        WHERE resolution_hash IS NULL AND cancelled = 0;
      PRAGMA user_version = 67;
    `);
  });
}

export function migrateSubmittedHostTools(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('host_executions') WHERE name = 'submitted_tool_catalog'")) {
      db.exec("ALTER TABLE host_executions ADD COLUMN submitted_tool_catalog TEXT CHECK(json_valid(submitted_tool_catalog))");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_tool_claims (
        call_id TEXT PRIMARY KEY NOT NULL REFERENCES host_tool_waits(call_id) ON DELETE CASCADE,
        claimant TEXT
      ) STRICT;
      PRAGMA user_version = 68;
    `);
  });
}

export function migrateToolMemoryReferences(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('tool_calls') WHERE name = 'memory_refs'")) {
      db.exec("ALTER TABLE tool_calls ADD COLUMN memory_refs TEXT CHECK(json_valid(memory_refs))");
      // Older search providers used the public matches envelope instead of a separate receipt.
      db.exec(`UPDATE tool_calls SET memory_refs = json_extract(content, '$.matches')
        WHERE name = 'search_bot_memory' AND status = 'complete' AND json_valid(content)
          AND CASE WHEN json_valid(content) THEN json_type(content, '$.matches') = 'array' END
          AND NOT EXISTS (SELECT 1 FROM host_executions h WHERE h.run_id = tool_calls.run_id)`);
    }
    db.exec("CREATE INDEX IF NOT EXISTS memories_active_pins ON memories(bot_id, pinned) WHERE deleted_at IS NULL");
    db.exec("PRAGMA user_version = 69");
  });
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
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(terms);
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
