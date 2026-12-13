// Captured from an empty v0.0.1 database in sqlite_schema order.
// Only whitespace has been adjusted for readability.
export const tables = `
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
CREATE TABLE "groups" (id TEXT PRIMARY KEY NOT NULL REFERENCES conversations(id)) STRICT;
CREATE TABLE conversation_members ( conversation_id TEXT NOT NULL REFERENCES conversations(id),
  kind TEXT NOT NULL CHECK (kind IN ('user', 'bot')), member_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')), joined_at TEXT, left_at TEXT, PRIMARY KEY (conversation_id,
  kind, member_id) ) STRICT;
`;
