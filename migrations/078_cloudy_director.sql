-- Cloudy as business director: one tool registry (MCP-shaped) over the business's connected systems.
--   cloudy_permissions: what Cloudy may do per connector — read (look and analyse), prepare (drafts and proposals
--                       that wait for approval) or execute (authorised actions). No row = the default for that connector.
--   cloudy_activity:    every tool Cloudy (or an MCP client) used, with its level, outcome and a short summary.
--   cloudy_tasks:       pending and completed tasks and reminders (created by the owner or proposed by Cloudy).
--   api_keys.allow_mcp: an API key may be used by MCP clients (read and prepare tools only) only when enabled.
CREATE TABLE cloudy_permissions (
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  connector TEXT NOT NULL CHECK (connector ~ '^[a-z_]{2,40}$'),
  level TEXT NOT NULL CHECK (level IN ('off', 'read', 'prepare', 'execute')),
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, connector)
);

CREATE TABLE cloudy_activity (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('chat', 'mcp')),
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  connector TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('read', 'prepare', 'execute')),
  input JSONB NOT NULL DEFAULT '{}',
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'error')),
  summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX cloudy_activity_business_idx ON cloudy_activity (business_id, id DESC);

CREATE TABLE cloudy_tasks (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  details TEXT,
  agent TEXT NOT NULL DEFAULT 'cloudy',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
  due_at TIMESTAMPTZ,
  proposed_by_cloudy BOOLEAN NOT NULL DEFAULT false,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX cloudy_tasks_business_idx ON cloudy_tasks (business_id, status, due_at);

ALTER TABLE api_keys ADD COLUMN allow_mcp BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE ad_messages DROP CONSTRAINT IF EXISTS ad_messages_topic_check;
ALTER TABLE ad_messages ADD CONSTRAINT ad_messages_topic_check CHECK (topic IN ('ask', 'onboarding', 'director'));
