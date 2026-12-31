import type { Sqlite } from "./database.js";

// Captured from an empty v0.0.1 database in sqlite_schema order.
// Only whitespace has been adjusted for readability.
const baselineTables = (groupColumns: string) => `
CREATE TABLE bots ( id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL ,
  owner_id TEXT NOT NULL DEFAULT 'local-owner',
  profile_version INTEGER NOT NULL DEFAULT 1 CHECK (profile_version >= 1), avatar BLOB, model TEXT) STRICT;
CREATE TABLE memories ( id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id), text TEXT NOT NULL ,
  tags TEXT NOT NULL DEFAULT '[]', visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private',
  'shared')), pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)), version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT) STRICT;
CREATE INDEX memories_by_bot ON memories(bot_id);
CREATE TABLE runs ( id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
  conversation_id TEXT REFERENCES conversations(id), input TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'interrupted')), output TEXT,
  error TEXT, request_key TEXT NOT NULL UNIQUE , owner_id TEXT NOT NULL DEFAULT 'local-owner',
  application_id TEXT REFERENCES applications(id), group_id TEXT REFERENCES groups(id),
  origin_message_id TEXT REFERENCES "messages"(id), parent_run_id TEXT REFERENCES runs(id),
  handoff_bot_id TEXT REFERENCES bots(id), handoff_text TEXT,
  origin_connection_id TEXT REFERENCES connector_accounts(id), output_preview TEXT,
  output_revision INTEGER NOT NULL DEFAULT 0, memory_command INTEGER NOT NULL DEFAULT 0, handoff_instruction TEXT,
  execution_attempt INTEGER NOT NULL DEFAULT 0, trigger_source TEXT CHECK (trigger_source IN ('schedule', 'webhook',
  'composio')), trigger_name TEXT, bot_profile_version INTEGER NOT NULL DEFAULT 1 CHECK (bot_profile_version >= 1),
  queue_order INTEGER NOT NULL DEFAULT 0,
  desktop_input_started INTEGER NOT NULL DEFAULT 0 CHECK (desktop_input_started IN (0, 1)), desktop_revision TEXT,
  model TEXT) STRICT;
CREATE INDEX runs_by_state ON runs(state);
CREATE INDEX runs_by_conversation ON runs(conversation_id);
CREATE TABLE events ( id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), state TEXT NOT NULL,
  at TEXT NOT NULL , kind TEXT NOT NULL DEFAULT 'run.state_changed', reference_id TEXT, payload TEXT) STRICT;
CREATE INDEX events_by_run ON events(run_id, id);
CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
  principal_kind TEXT NOT NULL DEFAULT 'user' CHECK (principal_kind IN ('user', 'service')),
  operator_id TEXT REFERENCES users(id), operator_revision INTEGER NOT NULL DEFAULT 0 CHECK (operator_revision >= 0),
  workspace_id TEXT NOT NULL DEFAULT 'local-workspace',
  workspace_role TEXT NOT NULL DEFAULT 'member' CHECK (workspace_role IN ('member', 'admin')),
  workspace_removed_at TEXT) STRICT;
CREATE TABLE applications ( id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, scopes TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)) , allowed_origins TEXT NOT NULL DEFAULT '[]',
  workspace_id TEXT NOT NULL DEFAULT 'local-workspace') STRICT;
CREATE TABLE group_events ( id INTEGER PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id), at TEXT NOT NULL,
  data TEXT NOT NULL ) STRICT;
CREATE INDEX group_events_by_group ON group_events(group_id, id);
CREATE INDEX runs_by_group ON runs(group_id);
CREATE INDEX runs_by_origin_message ON runs(origin_message_id);
CREATE UNIQUE INDEX runs_by_parent ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE TABLE webhooks ( id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id),
  application_id TEXT REFERENCES applications(id), name TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
  group_id TEXT REFERENCES groups(id), handoff_bot_id TEXT REFERENCES bots(id), instruction TEXT NOT NULL,
  payload_fields TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)) ,
  conversation_id TEXT REFERENCES conversations(id) CHECK (conversation_id IS NULL OR (group_id IS NULL AND handoff_bot_id IS NULL)), authentication TEXT NOT NULL DEFAULT 'hmac-sha256' CHECK (authentication IN ('hmac-sha256', 'bearer'))) STRICT;
CREATE INDEX webhooks_by_owner ON webhooks(owner_id);
CREATE TABLE webhook_deliveries ( webhook_id TEXT NOT NULL REFERENCES webhooks(id), external_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), at TEXT NOT NULL,
  PRIMARY KEY (webhook_id, external_id) ) STRICT;
CREATE TABLE schedules ( id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id),
  application_id TEXT REFERENCES applications(id), name TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
  group_id TEXT REFERENCES groups(id), handoff_bot_id TEXT REFERENCES bots(id), instruction TEXT NOT NULL,
  start_at_local TEXT NOT NULL, time_zone TEXT NOT NULL, cadence TEXT NOT NULL CHECK (cadence IN ('once', 'daily',
  'weekly', 'weekdays')), enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)), next_due INTEGER ,
  conversation_id TEXT REFERENCES conversations(id) CHECK (conversation_id IS NULL OR (group_id IS NULL AND handoff_bot_id IS NULL)), catch_up INTEGER NOT NULL DEFAULT 0 CHECK(catch_up IN (0, 1))) STRICT;
CREATE INDEX schedules_by_owner ON schedules(owner_id);
CREATE INDEX schedules_due ON schedules(enabled, next_due);
CREATE TABLE bot_tools ( bot_id TEXT NOT NULL REFERENCES bots(id), name TEXT NOT NULL, PRIMARY KEY (bot_id,
  name) ) STRICT;
CREATE TABLE tool_pauses ( run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id), continuation TEXT NOT NULL,
  expires_at INTEGER NOT NULL , worker_id TEXT, native_execution_id TEXT, desktop_retry_at INTEGER) STRICT;
CREATE TABLE action_requests ( id TEXT PRIMARY KEY NOT NULL REFERENCES tool_calls(id),
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'clarification')), status TEXT NOT NULL CHECK (status IN ('pending',
  'approved', 'denied', 'answered', 'expired')), expires_at INTEGER NOT NULL, resolution TEXT ,
  resolved_by TEXT REFERENCES users(id), resolved_at TEXT) STRICT;
CREATE INDEX action_requests_by_status ON action_requests(status, expires_at);
CREATE TABLE connector_links ( id TEXT PRIMARY KEY NOT NULL, state_hash TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES users(id), application_id TEXT REFERENCES applications(id),
  toolkit TEXT NOT NULL, auth_config_id TEXT NOT NULL, remote_account_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
  completed_at TEXT , credential_id TEXT REFERENCES app_credentials(id), request_origin TEXT) STRICT;
CREATE TABLE connector_accounts ( id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id),
  toolkit TEXT NOT NULL, auth_config_id TEXT NOT NULL, remote_account_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')), connected_at TEXT NOT NULL ) STRICT;
CREATE INDEX connector_accounts_by_owner ON connector_accounts(owner_id);
CREATE TABLE connector_grants ( id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES connector_accounts(id), bot_id TEXT NOT NULL REFERENCES bots(id),
  group_id TEXT REFERENCES groups(id), tool_slug TEXT NOT NULL, definition TEXT NOT NULL,
  fixed_arguments TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)) ) STRICT;
CREATE UNIQUE INDEX connector_grant_scope ON connector_grants(bot_id, COALESCE(group_id, ''), tool_slug) WHERE enabled = 1;
CREATE TABLE connector_triggers ( id TEXT PRIMARY KEY NOT NULL, remote_id TEXT NOT NULL UNIQUE,
  connection_id TEXT NOT NULL REFERENCES connector_accounts(id), owner_id TEXT NOT NULL REFERENCES users(id),
  application_id TEXT REFERENCES applications(id), trigger_slug TEXT NOT NULL, name TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id), group_id TEXT REFERENCES groups(id),
  handoff_bot_id TEXT REFERENCES bots(id), instruction TEXT NOT NULL, payload_fields TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)) ,
  conversation_id TEXT REFERENCES conversations(id) CHECK (conversation_id IS NULL OR (group_id IS NULL AND handoff_bot_id IS NULL))) STRICT;
CREATE INDEX connector_triggers_by_owner ON connector_triggers(owner_id);
CREATE TABLE connector_trigger_deliveries ( trigger_id TEXT NOT NULL REFERENCES connector_triggers(id),
  event_id TEXT NOT NULL, payload_hash TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
  accepted_at TEXT NOT NULL, PRIMARY KEY (trigger_id, event_id) ) STRICT;
CREATE TABLE bot_computers ( id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL UNIQUE REFERENCES bots(id) ,
  reserved_run_id TEXT REFERENCES runs(id)) STRICT;
CREATE TABLE run_leases ( run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id), id TEXT NOT NULL UNIQUE,
  acquired_at TEXT NOT NULL , worker_id TEXT) STRICT;
CREATE TABLE memory_revisions ( memory_id TEXT NOT NULL REFERENCES memories(id), version INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('created', 'updated', 'deleted')), at TEXT, source TEXT NOT NULL,
  PRIMARY KEY (memory_id, version) ) STRICT;
CREATE INDEX active_memory_recall ON memories(bot_id, visibility, pinned) WHERE deleted_at IS NULL;
CREATE TABLE run_artifact_inputs ( run_id TEXT NOT NULL REFERENCES runs(id),
  artifact_id TEXT NOT NULL REFERENCES artifacts(id), PRIMARY KEY (run_id, artifact_id) ) STRICT;
CREATE TABLE handoff_retries ( run_id TEXT NOT NULL REFERENCES runs(id), request_key TEXT NOT NULL,
  PRIMARY KEY (run_id, request_key) ) STRICT;
CREATE TABLE context_snapshots ( execution_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
  attempt INTEGER NOT NULL, created_at TEXT NOT NULL, snapshot TEXT NOT NULL ) STRICT;
CREATE INDEX context_snapshots_by_run ON context_snapshots(run_id, attempt);
CREATE TABLE agent_events ( event_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
  execution_id TEXT NOT NULL, local_seq INTEGER NOT NULL, type TEXT NOT NULL, proposal TEXT NOT NULL, UNIQUE (run_id,
  execution_id, local_seq) ) STRICT;
CREATE TABLE agent_windows ( run_id TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL, key TEXT NOT NULL,
  value TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY (run_id, attempt, key) ) STRICT;
CREATE TABLE agent_model_calls ( run_id TEXT NOT NULL REFERENCES runs(id), execution_id TEXT NOT NULL,
  call_id TEXT NOT NULL, usage TEXT, attempt INTEGER, purpose TEXT NOT NULL DEFAULT 'agent', model_id TEXT,
  started_at INTEGER, denied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (run_id, execution_id, call_id) ) STRICT;
CREATE TABLE agent_requests ( run_id TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL, body TEXT NOT NULL,
  context_execution_id TEXT REFERENCES context_snapshots(execution_id), session_id TEXT REFERENCES bot_sessions(id),
  tool_bindings TEXT, memory_ids TEXT, PRIMARY KEY (run_id, attempt) ) STRICT;
CREATE TABLE schedule_occurrences ( id TEXT PRIMARY KEY NOT NULL, schedule_id TEXT NOT NULL REFERENCES schedules(id),
  occurrence_key TEXT NOT NULL, scheduled_at TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('automatic',
  'manual')), status TEXT NOT NULL CHECK (status IN ('enqueued', 'missed', 'busy', 'authorization_revoked',
  'capability_unavailable')), run_id TEXT UNIQUE REFERENCES runs(id), UNIQUE (schedule_id, occurrence_key) ) STRICT;
CREATE TABLE group_result_deliveries ( id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
  group_id TEXT NOT NULL REFERENCES groups(id), artifact_id TEXT UNIQUE REFERENCES artifacts(id),
  created_at TEXT NOT NULL, message_id TEXT UNIQUE REFERENCES "messages"(id), published_at TEXT,
  CHECK ((message_id IS NULL) = (published_at IS NULL)) ) STRICT;
CREATE UNIQUE INDEX group_result_message_per_run ON group_result_deliveries(run_id) WHERE artifact_id IS NULL;
CREATE INDEX group_result_deliveries_by_run ON group_result_deliveries(run_id);
CREATE TABLE group_result_attempts ( delivery_id TEXT NOT NULL REFERENCES group_result_deliveries(id),
  attempt INTEGER NOT NULL, publisher_id TEXT NOT NULL, publisher_version TEXT NOT NULL, attempted_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('failed', 'published')), PRIMARY KEY (delivery_id, attempt) ) STRICT;
CREATE TABLE bot_profile_revisions ( bot_id TEXT NOT NULL REFERENCES bots(id),
  version INTEGER NOT NULL CHECK (version >= 1), name TEXT NOT NULL, instructions TEXT NOT NULL, model TEXT,
  PRIMARY KEY (bot_id, version) ) STRICT;
CREATE TABLE app_credentials ( id TEXT PRIMARY KEY NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  application_id TEXT NOT NULL REFERENCES applications(id), user_id TEXT NOT NULL REFERENCES users(id), label TEXT,
  created_at TEXT, revoked_at TEXT ) STRICT;
CREATE INDEX app_credentials_by_application ON app_credentials(application_id);
CREATE INDEX runs_by_application ON runs(application_id);
CREATE TABLE storage_bindings ( slot TEXT PRIMARY KEY NOT NULL CHECK (slot IN ('memoryStore', 'artifactStore')),
  id TEXT NOT NULL, version TEXT NOT NULL ) STRICT;
CREATE TABLE workspaces (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL) STRICT;
CREATE INDEX users_by_workspace ON users(workspace_id);
CREATE INDEX apps_by_workspace ON applications(workspace_id);
CREATE TABLE workspace_invitations ( id TEXT PRIMARY KEY NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), application_id TEXT NOT NULL REFERENCES applications(id),
  name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('member', 'admin')), expires_at INTEGER NOT NULL,
  issued_by TEXT NOT NULL REFERENCES users(id), accepted_by TEXT REFERENCES users(id), revoked_at TEXT,
  CHECK (accepted_by IS NULL OR revoked_at IS NULL) ) STRICT;
CREATE INDEX invitations_by_workspace ON workspace_invitations(workspace_id);
CREATE TABLE artifact_shares ( id TEXT PRIMARY KEY NOT NULL, artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  application_id TEXT NOT NULL REFERENCES applications(id), user_id TEXT NOT NULL REFERENCES users(id),
  granted_at TEXT NOT NULL, revoked_at TEXT ) STRICT;
CREATE UNIQUE INDEX active_artifact_share ON artifact_shares(artifact_id, application_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX recipient_artifact_shares ON artifact_shares(application_id, user_id) WHERE revoked_at IS NULL;
CREATE TABLE bot_shares ( id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id),
  application_id TEXT NOT NULL REFERENCES applications(id), user_id TEXT NOT NULL REFERENCES users(id),
  granted_at TEXT NOT NULL, revoked_at TEXT ) STRICT;
CREATE UNIQUE INDEX active_bot_share ON bot_shares(bot_id, application_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX recipient_bot_shares ON bot_shares(application_id, user_id) WHERE revoked_at IS NULL;
CREATE TABLE "conversations" ( id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('private', 'group')),
  bot_id TEXT REFERENCES bots(id), name TEXT, owner_id TEXT NOT NULL REFERENCES users(id),
  application_id TEXT REFERENCES applications(id), workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  CHECK ((kind = 'private' AND bot_id IS NOT NULL AND name IS NULL) OR (kind = 'group' AND bot_id IS NULL AND name IS NOT NULL AND application_id IS NULL)) ) STRICT;
CREATE INDEX private_conversations_by_owner ON conversations(owner_id, bot_id) WHERE kind = 'private';
CREATE TABLE "groups" (id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id)${groupColumns}) STRICT;
CREATE TABLE conversation_members ( conversation_id TEXT NOT NULL REFERENCES conversations(id),
  kind TEXT NOT NULL CHECK (kind IN ('user', 'bot')), member_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')), joined_at TEXT, left_at TEXT, PRIMARY KEY (conversation_id,
  kind, member_id) ) STRICT;
`;

export const tables = baselineTables("");

const remainingSchema = `
CREATE INDEX active_conversation_members ON conversation_members(kind, member_id, conversation_id) WHERE left_at IS NULL;
CREATE TABLE "messages" ( sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'bot')), author_id TEXT NOT NULL,
  author_name TEXT NOT NULL, text TEXT NOT NULL, mentions TEXT NOT NULL, at TEXT NOT NULL, request_key TEXT,
  run_id TEXT UNIQUE REFERENCES runs(id), source TEXT NOT NULL DEFAULT 'chat',
  attachments TEXT NOT NULL DEFAULT '[]', reply_to_id TEXT REFERENCES messages(id),
  group_route TEXT CHECK(group_route IS NULL OR json_valid(group_route)), UNIQUE (conversation_id, author_id,
  request_key) ) STRICT;
CREATE INDEX messages_by_conversation ON messages(conversation_id, sequence);
CREATE TABLE bot_sessions ( id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  bot_id TEXT NOT NULL REFERENCES bots(id), UNIQUE (conversation_id, bot_id) ) STRICT;
CREATE TABLE automation_retries ( run_id TEXT NOT NULL REFERENCES runs(id), request_key TEXT NOT NULL,
  PRIMARY KEY (run_id, request_key) ) STRICT;
CREATE TABLE "tool_calls" ( id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
  continuation TEXT NOT NULL, interrupt_id TEXT NOT NULL, model_call_id TEXT NOT NULL, name TEXT NOT NULL,
  version TEXT NOT NULL, parameters TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ready', 'pending',
  'executing', 'complete', 'denied', 'failed', 'unknown')), content TEXT, binding TEXT,
  attempt INTEGER NOT NULL CHECK (attempt >= 0), effect TEXT CHECK (effect IN ('read', 'write', 'user_input',
  'desktop', 'handoff')), host_approval INTEGER NOT NULL DEFAULT 0 CHECK(host_approval IN (0, 1)),
  memory_refs TEXT CHECK(json_valid(memory_refs)), UNIQUE (run_id, attempt, interrupt_id), UNIQUE (run_id, attempt,
  model_call_id) ) STRICT;
CREATE INDEX tool_calls_by_pause ON tool_calls(run_id, continuation, status);
CREATE INDEX events_by_action ON events(id) WHERE kind IN ('action.required', 'action.resolved', 'action.expired');
CREATE TABLE run_attempt_executions ( run_id TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL,
  execution_id TEXT NOT NULL, worker_id TEXT, PRIMARY KEY (run_id, attempt) ) STRICT;
CREATE TABLE conversation_creation_requests ( owner_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  application_scope TEXT NOT NULL, request_key TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, PRIMARY KEY (owner_id, bot_id,
  application_scope, request_key) ) STRICT;
CREATE TABLE connector_revocation_receipts ( connection_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_accounts(id) ON DELETE CASCADE, confirmed_at TEXT NOT NULL ) STRICT;
CREATE TABLE connector_trigger_disable_receipts ( trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_triggers(id) ON DELETE CASCADE, confirmed_at TEXT NOT NULL ) STRICT;
CREATE TABLE undispatched_run_leases ( lease_id TEXT PRIMARY KEY NOT NULL REFERENCES run_leases(id) ON DELETE CASCADE ) STRICT;
CREATE TABLE agent_pause_receipts ( execution_id TEXT PRIMARY KEY NOT NULL,
  event_id TEXT NOT NULL REFERENCES agent_events(event_id), tool_digest TEXT NOT NULL ) STRICT;
CREATE TABLE artifact_digests ( artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL ) STRICT;
CREATE INDEX schedule_history_by_rule ON schedule_occurrences(schedule_id);
CREATE INDEX webhook_history_by_rule ON webhook_deliveries(webhook_id);
CREATE INDEX connector_history_by_rule ON connector_trigger_deliveries(trigger_id);
CREATE INDEX messages_manual_preview ON messages(conversation_id, sequence) WHERE author_kind = 'user' AND source = 'chat';
CREATE TABLE bot_creation_requests ( owner_id TEXT NOT NULL, application_scope TEXT NOT NULL,
  request_key TEXT NOT NULL, request_hash TEXT NOT NULL, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  PRIMARY KEY (owner_id, application_scope, request_key) ) STRICT;
CREATE TABLE schedule_creation_requests ( owner_id TEXT NOT NULL, application_scope TEXT NOT NULL,
  request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE, PRIMARY KEY (owner_id, application_scope,
  request_key) ) STRICT;
CREATE TABLE webhook_creation_requests ( owner_id TEXT NOT NULL, application_scope TEXT NOT NULL,
  request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE, PRIMARY KEY (owner_id, application_scope,
  request_key) ) STRICT;
CREATE TABLE connector_trigger_creation_requests ( owner_id TEXT NOT NULL, application_scope TEXT NOT NULL,
  request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
  trigger_id TEXT REFERENCES connector_triggers(id) ON DELETE CASCADE, retry_binding TEXT, upsert_hash TEXT NOT NULL,
  superseded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (owner_id, application_scope, request_key) ) STRICT;
CREATE INDEX connector_trigger_creation_requests_by_rule ON connector_trigger_creation_requests(trigger_id);
CREATE INDEX connector_trigger_pending_upserts ON connector_trigger_creation_requests(upsert_hash) WHERE trigger_id IS NULL AND superseded = 0;
CREATE TABLE computer_handback_receipts ( computer_id TEXT NOT NULL REFERENCES bot_computers(id) ON DELETE CASCADE,
  lease_digest BLOB NOT NULL, holder TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (computer_id,
  lease_digest) ) STRICT;
CREATE INDEX computer_handback_receipts_expiry ON computer_handback_receipts(expires_at);
CREATE TABLE webhook_rotation_requests ( webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  application_scope TEXT NOT NULL, request_key TEXT NOT NULL, replacement_hash TEXT NOT NULL,
  PRIMARY KEY (webhook_id, application_scope, request_key), UNIQUE (webhook_id, replacement_hash) ) STRICT;
CREATE TABLE connector_trigger_rebindings ( trigger_id TEXT PRIMARY KEY NOT NULL REFERENCES connector_triggers(id) ON DELETE CASCADE, rebound_at INTEGER NOT NULL ) STRICT;
CREATE TABLE "artifacts" ( id TEXT PRIMARY KEY NOT NULL, run_id TEXT REFERENCES runs(id), name TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ( 'text/plain', 'text/markdown', 'application/octet-stream',
  'image/png', 'image/jpeg', 'image/webp' )), size INTEGER NOT NULL, created_at TEXT NOT NULL,
  published INTEGER NOT NULL CHECK (published IN (0, 1)) DEFAULT 0 ,
  intermediate INTEGER NOT NULL DEFAULT 0 CHECK(intermediate IN (0, 1))) STRICT;
CREATE INDEX artifacts_by_run ON artifacts(run_id);
CREATE TABLE artifact_uploads ( artifact_id TEXT PRIMARY KEY NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL, application_id TEXT NOT NULL, request_key TEXT NOT NULL,
  group_id TEXT REFERENCES groups(id), UNIQUE (owner_id, application_id, request_key) ) STRICT;
CREATE TABLE bot_memory_capture ( bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id) ON DELETE CASCADE ) STRICT;
CREATE TABLE memory_capture_jobs ( run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
  implementation TEXT NOT NULL, available_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  lease TEXT ) STRICT;
CREATE INDEX memory_capture_due ON memory_capture_jobs(implementation, available_at);
CREATE TABLE memory_capture_receipts ( run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ) STRICT;
CREATE TABLE memory_capture_fingerprints ( bot_id TEXT NOT NULL REFERENCES bots(id), digest TEXT NOT NULL,
  PRIMARY KEY (bot_id, digest) ) STRICT;
CREATE TABLE tool_result_images ( call_id TEXT PRIMARY KEY NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
  digest TEXT NOT NULL, data TEXT NOT NULL ) STRICT;
CREATE INDEX tool_result_images_digest ON tool_result_images(digest);
CREATE TABLE run_steering ( id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL, request_key TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, offered_at TEXT,
  received_at TEXT, UNIQUE (run_id, request_key) ) STRICT;
CREATE INDEX run_steering_attempt ON run_steering(run_id, attempt);
CREATE INDEX agent_model_calls_started_at ON agent_model_calls(started_at);
CREATE INDEX agent_model_calls_attempt ON agent_model_calls(run_id, attempt);
CREATE TABLE group_team_tasks ( coordinator_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  draft_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE, policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL, allowed_tools TEXT NOT NULL CHECK(json_valid(allowed_tools)),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision IN (0, 1)),
  decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending', 'accepted', 'rejected',
  'superseded')) ) STRICT;
CREATE INDEX group_team_tasks_coordinator ON group_team_tasks(coordinator_id);
CREATE TABLE step_timing ( run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('model','tool','worker_reconnect')), step_id TEXT NOT NULL,
  started_ms INTEGER NOT NULL, finished_ms INTEGER, PRIMARY KEY(run_id, kind, step_id) ) STRICT;
CREATE TRIGGER time_tool_start AFTER UPDATE OF status ON tool_calls
    WHEN NEW.status = 'executing' AND OLD.status = 'ready' BEGIN
    INSERT INTO step_timing VALUES (NEW.run_id, 'tool', NEW.id, CAST(unixepoch('subsec')*1000 AS INTEGER), NULL);
  END;
CREATE TRIGGER time_tool_finish AFTER UPDATE OF status ON tool_calls
    WHEN OLD.status = 'executing' AND NEW.status <> 'executing' BEGIN
    UPDATE step_timing SET finished_ms = CAST(unixepoch('subsec')*1000 AS INTEGER)
      WHERE run_id = NEW.run_id AND kind = 'tool' AND step_id = NEW.id;
  END;
CREATE TABLE run_execution_events ( id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL, at TEXT NOT NULL,
  detail TEXT NOT NULL CHECK(json_valid(detail)) ) STRICT;
CREATE INDEX run_execution_events_by_run ON run_execution_events(run_id, id);
CREATE TRIGGER execution_event_run_state AFTER INSERT ON events
    WHEN NEW.kind = 'run.state_changed' BEGIN
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
        VALUES (NEW.run_id, COALESCE(json_extract(NEW.payload, '$.attempt'), 0), NEW.at,
          json_patch(json_object('type', NEW.kind, 'state', NEW.state),
            json_object('error', json_extract(NEW.payload, '$.error'), 'failureStage', json_extract(NEW.payload, '$.failureStage'))));
  END;
CREATE TRIGGER execution_event_tool_offer AFTER INSERT ON tool_calls BEGIN
    INSERT INTO run_execution_events(run_id, attempt, at, detail)
      VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        json_object('type', 'tool.state_changed', 'callId', NEW.id, 'modelToolCallId', NEW.model_call_id,
          'name', NEW.name, 'status', NEW.status));
  END;
CREATE TRIGGER execution_event_tool_state AFTER UPDATE OF status ON tool_calls
    WHEN OLD.status <> NEW.status BEGIN
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
        VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('type', 'tool.state_changed', 'callId', NEW.id, 'modelToolCallId', NEW.model_call_id,
            'name', NEW.name, 'status', NEW.status));
  END;
CREATE TRIGGER execution_event_model_call AFTER INSERT ON agent_model_calls
    WHEN NEW.purpose <> 'memory_capture' BEGIN
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
        VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', NEW.started_at / 1000.0, 'unixepoch'),
          json_object('type', CASE NEW.denied WHEN 1 THEN 'model.call_denied' ELSE 'model.call_started' END,
            'executionId', NEW.execution_id, 'callId', NEW.call_id, 'modelId', NEW.model_id, 'purpose', NEW.purpose));
  END;
CREATE TRIGGER execution_event_model_usage AFTER UPDATE OF usage ON agent_model_calls
    WHEN OLD.usage IS NULL AND NEW.usage IS NOT NULL AND NEW.purpose <> 'memory_capture' BEGIN
      INSERT INTO run_execution_events(run_id, attempt, at, detail)
        VALUES (NEW.run_id, NEW.attempt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('type', 'model.usage_reported', 'executionId', NEW.execution_id, 'callId', NEW.call_id,
            'purpose', NEW.purpose, 'usage', json(CASE json_extract(NEW.usage, '$.status') WHEN 'known' THEN
              json_object('status', 'known', 'inputTokens', json_extract(NEW.usage, '$.input_tokens'),
                'outputTokens', json_extract(NEW.usage, '$.output_tokens'))
              ELSE json_object('status', 'unknown') END)));
  END;
CREATE TABLE host_executions ( run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL, profile_version TEXT NOT NULL, route_version TEXT,
  request TEXT NOT NULL CHECK(json_valid(request)) ,
  submitted_tool_catalog TEXT CHECK(json_valid(submitted_tool_catalog))) STRICT;
CREATE TABLE host_tool_waits ( call_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES host_executions(run_id) ON DELETE CASCADE, attempt INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('approval', 'job', 'child')), reference TEXT NOT NULL,
  expires_at INTEGER NOT NULL, child_run_id TEXT UNIQUE REFERENCES host_executions(run_id), resolution_hash TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0, 1)) ) STRICT;
CREATE INDEX host_tool_waits_run ON host_tool_waits(run_id, attempt) WHERE resolution_hash IS NULL AND cancelled = 0;
CREATE TABLE host_tool_claims ( call_id TEXT PRIMARY KEY NOT NULL REFERENCES host_tool_waits(call_id) ON DELETE CASCADE, claimant TEXT ) STRICT;
CREATE INDEX memories_active_pins ON memories(bot_id, pinned) WHERE deleted_at IS NULL;
INSERT INTO users VALUES ('local-owner', 'Local owner', 'user', NULL, 0, 'local-workspace', 'admin', NULL);
INSERT INTO workspaces VALUES ('local-workspace', 'Local workspace');
PRAGMA user_version = 69;
`;

export const groupSettingColumns = [
  "original_name TEXT",
  "learning_enabled INTEGER NOT NULL DEFAULT 1 CHECK(learning_enabled IN (0,1))",
  "resume_after INTEGER NOT NULL DEFAULT 0",
  "mentions_only INTEGER NOT NULL DEFAULT 0 CHECK(mentions_only IN (0,1))",
];

// Keep the release fixture intact. New stores can declare group settings up front
// rather than reparsing the entire schema for each ALTER TABLE.
export function migrateBaseline(db: Sqlite, fresh = false): void {
  const schema = fresh ? baselineTables(", " + groupSettingColumns.join(", ")) : tables;
  db.transaction(() => db.exec(schema + remainingSchema));
}
