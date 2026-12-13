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

export function migrateComputerReservation(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE bot_computers ADD COLUMN reserved_run_id TEXT REFERENCES runs(id);
    PRAGMA user_version = 33;
  `));
}

export function migrateWebhookAuthentication(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE webhooks ADD COLUMN authentication TEXT NOT NULL DEFAULT 'hmac-sha256'
      CHECK (authentication IN ('hmac-sha256', 'bearer'));
    PRAGMA user_version = 34;
  `));
}

export function migrateDesktopRevision(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE runs ADD COLUMN desktop_revision TEXT;
    PRAGMA user_version = 35;
  `));
}

export function migrateAgentToolBindings(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE agent_requests ADD COLUMN tool_bindings TEXT;
    PRAGMA user_version = 36;
  `));
}

export function migrateAgentMemoryReferences(db: Sqlite): void {
  db.transaction(() => db.exec(`
    ALTER TABLE agent_requests ADD COLUMN memory_ids TEXT;
    PRAGMA user_version = 37;
  `));
}

export function migrateRunAttemptExecutions(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS run_attempt_executions (
      run_id TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL,
      execution_id TEXT NOT NULL, worker_id TEXT, PRIMARY KEY (run_id, attempt)
    ) STRICT;
    INSERT OR IGNORE INTO run_attempt_executions (run_id, attempt, execution_id, worker_id)
      SELECT r.id, r.execution_attempt, lease.id, lease.worker_id FROM run_leases lease JOIN runs r ON r.id = lease.run_id;
    PRAGMA user_version = 38;
  `));
}

export function migrateConversationCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_creation_requests (
      owner_id TEXT NOT NULL, bot_id TEXT NOT NULL, application_scope TEXT NOT NULL,
      request_key TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, bot_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 39;
  `));
}

export function migrateConnectorRevocationReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_revocation_receipts (
      connection_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_accounts(id) ON DELETE CASCADE,
      confirmed_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 40;
  `));
}

export function migrateConnectorTriggerDisableReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_trigger_disable_receipts (
      trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_triggers(id) ON DELETE CASCADE,
      confirmed_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 41;
  `));
}

export function migrateUndispatchedRunLeases(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS undispatched_run_leases (
      lease_id TEXT PRIMARY KEY NOT NULL REFERENCES run_leases(id) ON DELETE CASCADE
    ) STRICT;
    PRAGMA user_version = 42;
  `));
}

export function migrateAgentPauseReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS agent_pause_receipts (
      execution_id TEXT PRIMARY KEY NOT NULL, event_id TEXT NOT NULL REFERENCES agent_events(event_id), tool_digest TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 43;
  `));
}

export function migrateArtifactDigests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS artifact_digests (
      artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE, sha256 TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 44;
  `));
}

export function migrateAutomationHistoryIndexes(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE INDEX IF NOT EXISTS schedule_history_by_rule ON schedule_occurrences(schedule_id);
    CREATE INDEX IF NOT EXISTS webhook_history_by_rule ON webhook_deliveries(webhook_id);
    CREATE INDEX IF NOT EXISTS connector_history_by_rule ON connector_trigger_deliveries(trigger_id);
    PRAGMA user_version = 45;
  `));
}

export function migrateConversationPreviewIndex(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE INDEX IF NOT EXISTS messages_manual_preview ON messages(conversation_id, sequence)
      WHERE author_kind = 'user' AND source = 'chat';
    PRAGMA user_version = 46;
  `));
}

export function migrateBotCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS bot_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 47;
  `));
}

export function migrateScheduleCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 48;
  `));
}

export function migrateWebhookCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    PRAGMA user_version = 49;
  `));
}

export function migrateConnectorTriggerCreationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_trigger_creation_requests (
      owner_id TEXT NOT NULL, application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, trigger_id TEXT REFERENCES connector_triggers(id) ON DELETE CASCADE,
      retry_binding TEXT, upsert_hash TEXT NOT NULL, superseded INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_id, application_scope, request_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS connector_trigger_creation_requests_by_rule ON connector_trigger_creation_requests(trigger_id);
    CREATE INDEX IF NOT EXISTS connector_trigger_pending_upserts ON connector_trigger_creation_requests(upsert_hash)
      WHERE trigger_id IS NULL AND superseded = 0;
    PRAGMA user_version = 50;
  `));
}

export function migrateComputerHandbackReceipts(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS computer_handback_receipts (
      computer_id TEXT NOT NULL REFERENCES bot_computers(id) ON DELETE CASCADE,
      lease_digest BLOB NOT NULL, holder TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (computer_id, lease_digest)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS computer_handback_receipts_expiry ON computer_handback_receipts(expires_at);
    PRAGMA user_version = 51;
  `));
}

export function migrateWebhookRotationRequests(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_rotation_requests (
      webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      application_scope TEXT NOT NULL, request_key TEXT NOT NULL, replacement_hash TEXT NOT NULL,
      PRIMARY KEY (webhook_id, application_scope, request_key),
      UNIQUE (webhook_id, replacement_hash)
    ) STRICT;
    PRAGMA user_version = 52;
  `));
}

export function migrateConnectorTriggerRebinding(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS connector_trigger_rebindings (
      trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_triggers(id) ON DELETE CASCADE,
      rebound_at INTEGER NOT NULL
    ) STRICT;
    PRAGMA user_version = 53;
  `));
}

export function migrateArtifactUploads(db: Sqlite): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE artifacts_next (
          id TEXT PRIMARY KEY NOT NULL, run_id TEXT REFERENCES runs(id), name TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (media_type IN (
            'text/plain', 'text/markdown', 'application/octet-stream', 'image/png', 'image/jpeg', 'image/webp'
          )),
          size INTEGER NOT NULL, created_at TEXT NOT NULL, published INTEGER NOT NULL CHECK (published IN (0, 1)) DEFAULT 0
        ) STRICT;
        INSERT INTO artifacts_next (rowid, id, run_id, name, media_type, size, created_at, published)
        SELECT rowid, id, run_id, name, media_type, size, created_at, published FROM artifacts ORDER BY rowid;
        DROP TABLE artifacts;
        ALTER TABLE artifacts_next RENAME TO artifacts;
        CREATE INDEX artifacts_by_run ON artifacts(run_id);
        CREATE TABLE IF NOT EXISTS artifact_uploads (
          artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL, application_id TEXT NOT NULL, request_key TEXT NOT NULL,
          group_id TEXT REFERENCES groups(id),
          UNIQUE (owner_id, application_id, request_key)
        ) STRICT;
        PRAGMA user_version = 54;
      `);
      if (db.get("PRAGMA foreign_key_check")) throw new Error("Artifact upload migration failed foreign key validation");
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function migrateMemoryCapture(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS bot_memory_capture (
      bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memory_capture_jobs (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
      implementation TEXT NOT NULL, available_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, lease TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_capture_due ON memory_capture_jobs(implementation, available_at);
    CREATE TABLE IF NOT EXISTS memory_capture_receipts (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memory_capture_fingerprints (
      bot_id TEXT NOT NULL REFERENCES bots(id), digest TEXT NOT NULL,
      PRIMARY KEY (bot_id, digest)
    ) STRICT;
    PRAGMA user_version = 55;
  `));
}

export function migrateBotModels(db: Sqlite): void {
  db.transaction(() => {
    for (const table of ["bots", "bot_profile_revisions", "runs"]) {
      if (!db.get("SELECT 1 FROM pragma_table_info(?) WHERE name = 'model'", table)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN model TEXT`);
      }
    }
    db.exec("PRAGMA user_version = 56");
  });
}

export function migrateToolResultImages(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS tool_result_images (
      call_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
      digest TEXT NOT NULL,
      data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tool_result_images_digest ON tool_result_images(digest);
    PRAGMA user_version = 57;
  `));
}

export function migrateRunSteering(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS run_steering (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      request_key TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      offered_at TEXT,
      received_at TEXT,
      UNIQUE (run_id, request_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS run_steering_attempt ON run_steering(run_id, attempt);
    PRAGMA user_version = 58;
  `));
}

export function migrateModelUsage(db: Sqlite): void {
  db.transaction(() => {
    for (const [column, declaration] of [
      ["attempt", "INTEGER"],
      ["purpose", "TEXT NOT NULL DEFAULT 'agent'"],
      ["model_id", "TEXT"],
      ["started_at", "INTEGER"],
      ["denied", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if (!db.get("SELECT 1 FROM pragma_table_info('agent_model_calls') WHERE name = ?", column)) {
        db.exec(`ALTER TABLE agent_model_calls ADD COLUMN ${column} ${declaration}`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS agent_model_calls_started_at ON agent_model_calls(started_at);
      CREATE INDEX IF NOT EXISTS agent_model_calls_attempt ON agent_model_calls(run_id, attempt);
      PRAGMA user_version = 59;`);
  });
}

export function migrateOneTimeFollowUps(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('schedules') WHERE name = 'catch_up'")) {
      db.exec("ALTER TABLE schedules ADD COLUMN catch_up INTEGER NOT NULL DEFAULT 0 CHECK(catch_up IN (0, 1))");
    }
    db.exec("PRAGMA user_version = 60");
  });
}

export function migrateGroupRoutes(db: Sqlite): void {
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'group_route'")) {
      db.exec("ALTER TABLE messages ADD COLUMN group_route TEXT CHECK(group_route IS NULL OR json_valid(group_route))");
    }
    db.exec("PRAGMA user_version = 61");
  });
}

export function migrateGroupTeamTasks(db: Sqlite): void {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS group_team_tasks (
      coordinator_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      draft_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      policy_id TEXT NOT NULL, policy_version TEXT NOT NULL, allowed_tools TEXT NOT NULL CHECK(json_valid(allowed_tools)),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision IN (0, 1)),
      decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending', 'accepted', 'rejected', 'superseded'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS group_team_tasks_coordinator ON group_team_tasks(coordinator_id);
    PRAGMA user_version = 62;
  `));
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
