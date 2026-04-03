PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR REPLACE INTO schema_meta (key, value)
VALUES ('schema_version', 'v0.1');

CREATE TABLE IF NOT EXISTS user_profiles (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  locale TEXT,
  timezone TEXT NOT NULL,
  preferences_json TEXT,
  default_model_provider TEXT,
  default_model TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  workspace_type TEXT NOT NULL DEFAULT 'local'
    CHECK (workspace_type IN ('local', 'virtual')),
  runtime_config_json TEXT,
  last_opened_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES user_profiles(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'archived')),
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_message_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  conversation_id TEXT,
  parent_task_id TEXT,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN (
      'draft',
      'planned',
      'queued',
      'running',
      'waiting_user',
      'blocked',
      'succeeded',
      'failed',
      'cancelled'
    )),
  execution_mode TEXT NOT NULL DEFAULT 'interactive'
    CHECK (execution_mode IN ('interactive', 'background')),
  trigger_source TEXT NOT NULL DEFAULT 'conversation'
    CHECK (trigger_source IN (
      'conversation',
      'manual',
      'schedule',
      'event',
      'retry',
      'system'
    )),
  priority INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  assignee_agent TEXT NOT NULL DEFAULT 'Coordinator',
  plan_json TEXT,
  context_json TEXT,
  output_summary TEXT,
  error_summary TEXT,
  created_by_user_id TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
  FOREIGN KEY (parent_task_id) REFERENCES tasks(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by_user_id) REFERENCES user_profiles(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  task_id TEXT,
  sequence_no INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  message_type TEXT NOT NULL DEFAULT 'text'
    CHECK (message_type IN ('text', 'event', 'tool_use', 'tool_result', 'summary')),
  content_text TEXT,
  content_json TEXT,
  model_provider TEXT,
  model_name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL,
  UNIQUE (conversation_id, sequence_no)
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  status TEXT NOT NULL
    CHECK (status IN ('running', 'suspended', 'succeeded', 'failed', 'cancelled')),
  harness_phase TEXT
    CHECK (harness_phase IN (
      'context_loading',
      'model_turn',
      'executing',
      'validating',
      'persisting',
      'waiting_user',
      'blocked',
      'completed'
    )),
  attention_reason TEXT
    CHECK (attention_reason IN (
      'user_input_required',
      'blocked_dependency',
      'approval_required'
    )),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  checkpoint_uri TEXT,
  trigger_payload_json TEXT,
  validation_result_json TEXT,
  usage_json TEXT,
  failure_reason TEXT,
  logs_path TEXT,
  last_heartbeat_at TEXT,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ended_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  UNIQUE (task_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS task_steps (
  id TEXT PRIMARY KEY,
  task_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  step_index INTEGER NOT NULL CHECK (step_index >= 1),
  kind TEXT NOT NULL
    CHECK (kind IN (
      'context',
      'safety',
      'assistant_turn',
      'tool',
      'agent',
      'verification',
      'memory',
      'retry',
      'user_wait',
      'commit'
    )),
  title TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'skipped')),
  input_json TEXT,
  output_json TEXT,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (task_run_id) REFERENCES task_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  UNIQUE (task_run_id, step_index)
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  task_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  step_id TEXT,
  parent_agent_run_id TEXT,
  agent_name TEXT NOT NULL,
  agent_role TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled')),
  input_summary TEXT,
  output_summary TEXT,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ended_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (task_run_id) REFERENCES task_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (step_id) REFERENCES task_steps(id) ON DELETE SET NULL,
  FOREIGN KEY (parent_agent_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS tool_invocations (
  id TEXT PRIMARY KEY,
  tool_use_id TEXT NOT NULL UNIQUE,
  task_run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_run_id TEXT,
  step_id TEXT,
  output_artifact_id TEXT,
  tool_name TEXT NOT NULL,
  tool_alias TEXT,
  protocol_family TEXT NOT NULL DEFAULT 'claude-code-compatible',
  status TEXT NOT NULL
    CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled')),
  is_read_only INTEGER NOT NULL DEFAULT 0 CHECK (is_read_only IN (0, 1)),
  is_destructive INTEGER NOT NULL DEFAULT 0 CHECK (is_destructive IN (0, 1)),
  is_concurrency_safe INTEGER NOT NULL DEFAULT 0 CHECK (is_concurrency_safe IN (0, 1)),
  input_json TEXT NOT NULL,
  output_json TEXT,
  error_text TEXT,
  duration_ms INTEGER,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ended_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (task_run_id) REFERENCES task_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (agent_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL,
  FOREIGN KEY (step_id) REFERENCES task_steps(id) ON DELETE SET NULL,
  FOREIGN KEY (output_artifact_id) REFERENCES artifacts(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  task_run_id TEXT,
  agent_run_id TEXT,
  kind TEXT NOT NULL
    CHECK (kind IN ('diff', 'file', 'screenshot', 'web_extract', 'report', 'log', 'tool_result', 'transcript')),
  title TEXT NOT NULL,
  storage_uri TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (task_run_id) REFERENCES task_runs(id) ON DELETE SET NULL,
  FOREIGN KEY (agent_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  parent_memory_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('user', 'workspace', 'task', 'procedure')),
  user_id TEXT,
  workspace_id TEXT,
  task_id TEXT,
  memory_type TEXT NOT NULL
    CHECK (memory_type IN ('preference', 'constraint', 'fact', 'procedure', 'summary')),
  memory_role TEXT NOT NULL DEFAULT 'single'
    CHECK (memory_role IN ('single', 'core_index', 'child')),
  title TEXT NOT NULL,
  summary TEXT,
  storage_uri TEXT NOT NULL,
  source_type TEXT NOT NULL
    CHECK (source_type IN ('manual', 'extracted', 'task', 'system')),
  source_ref TEXT,
  importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  content_size_chars INTEGER NOT NULL DEFAULT 0 CHECK (content_size_chars >= 0),
  tags_json TEXT,
  last_accessed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (parent_memory_id) REFERENCES memories(id) ON DELETE SET NULL,
  FOREIGN KEY (user_id) REFERENCES user_profiles(id) ON DELETE SET NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_schedules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  schedule_kind TEXT NOT NULL DEFAULT 'cron'
    CHECK (schedule_kind IN ('cron')),
  schedule_expr TEXT NOT NULL,
  timezone TEXT NOT NULL,
  task_title_template TEXT NOT NULL,
  goal_template TEXT NOT NULL,
  task_input_json TEXT,
  assignee_agent TEXT NOT NULL DEFAULT 'Coordinator',
  next_run_at TEXT,
  last_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  workspace_id TEXT,
  task_id TEXT,
  task_run_id TEXT,
  inbox_type TEXT NOT NULL
    CHECK (inbox_type IN ('task_completed', 'task_failed', 'approval_required', 'info')),
  title TEXT NOT NULL,
  body_text TEXT,
  payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'unread'
    CHECK (status IN ('unread', 'read', 'archived')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  read_at TEXT,
  archived_at TEXT,
  FOREIGN KEY (user_id) REFERENCES user_profiles(id) ON DELETE SET NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (task_run_id) REFERENCES task_runs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  workspace_id TEXT,
  task_id TEXT NOT NULL,
  task_run_id TEXT,
  agent_run_id TEXT,
  approval_kind TEXT NOT NULL
    CHECK (approval_kind IN ('destructive_command', 'external_send', 'browser_submit', 'custom')),
  reason TEXT NOT NULL,
  request_payload_json TEXT,
  response_payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT,
  FOREIGN KEY (user_id) REFERENCES user_profiles(id) ON DELETE SET NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (task_run_id) REFERENCES task_runs(id) ON DELETE SET NULL,
  FOREIGN KEY (agent_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_workspaces_user_id
  ON workspaces(user_id);

CREATE INDEX IF NOT EXISTS idx_conversations_workspace_updated_at
  ON conversations(workspace_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_sequence
  ON conversation_messages(conversation_id, sequence_no);

CREATE INDEX IF NOT EXISTS idx_messages_task_id
  ON conversation_messages(task_id);

CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status_updated_at
  ON tasks(workspace_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_conversation_id
  ON tasks(conversation_id);

CREATE INDEX IF NOT EXISTS idx_tasks_parent_task_id
  ON tasks(parent_task_id);

CREATE INDEX IF NOT EXISTS idx_task_runs_task_attempt
  ON task_runs(task_id, attempt_no);

CREATE INDEX IF NOT EXISTS idx_task_steps_run_step
  ON task_steps(task_run_id, step_index);

CREATE INDEX IF NOT EXISTS idx_agent_runs_task_run
  ON agent_runs(task_run_id, started_at);

CREATE INDEX IF NOT EXISTS idx_agent_runs_parent
  ON agent_runs(parent_agent_run_id);

CREATE INDEX IF NOT EXISTS idx_tool_invocations_task_run_started_at
  ON tool_invocations(task_run_id, started_at);

CREATE INDEX IF NOT EXISTS idx_tool_invocations_tool_name
  ON tool_invocations(tool_name, started_at);

CREATE INDEX IF NOT EXISTS idx_artifacts_task
  ON artifacts(task_id, created_at);

CREATE INDEX IF NOT EXISTS idx_memories_scope_workspace
  ON memories(scope, workspace_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_task_id
  ON memories(task_id);

CREATE INDEX IF NOT EXISTS idx_memories_parent_memory_id
  ON memories(parent_memory_id);

CREATE INDEX IF NOT EXISTS idx_task_schedules_enabled_next_run
  ON task_schedules(enabled, next_run_at);

CREATE INDEX IF NOT EXISTS idx_inbox_items_status_created_at
  ON inbox_items(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_approval_requests_status_requested_at
  ON approval_requests(status, requested_at DESC);
