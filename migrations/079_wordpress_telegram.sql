-- Two connectors each business authorises with its own credentials, used by Cloudy through the tool registry.
--
-- WordPress / WooCommerce
--   wordpress_connections: one site per business. The login (WooCommerce consumer key or WordPress user name)
--                          and the secret (consumer secret or Application Password) are stored encrypted
--                          (AES-256-GCM, SKYFLY_ENCRYPTION_KEY). Status comes from a real check against the site.
--   wordpress_changes:     store updates prepared by Cloudy or the owner (price, sale price, stock, product
--                          status, order status). They change the store only when the owner applies them
--                          (or, for low-impact order statuses, when the owner gave Cloudy "Execute").
--
-- Telegram
--   telegram_connections: one bot per business (token from BotFather, stored encrypted). Incoming updates are
--                         accepted only with this bot's secret header, on a path unique to the bot.
--   telegram_chats:       who talks to the bot. 'alerts' chats belong to the business team (linked with a
--                         one-time code). 'customer' chats are people who started the bot themselves.
--   telegram_messages:    every outgoing message, with its approval and its delivery result from Telegram.
CREATE TABLE wordpress_connections (
  business_id BIGINT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  site_url TEXT NOT NULL CHECK (length(site_url) <= 300),
  auth_kind TEXT NOT NULL CHECK (auth_kind IN ('woocommerce_key', 'application_password')),
  login_enc TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  secret_hint TEXT,
  site_name TEXT,
  has_woocommerce BOOLEAN NOT NULL DEFAULT false,
  can_write TEXT NOT NULL DEFAULT 'unknown' CHECK (can_write IN ('yes', 'no', 'unknown')),
  status TEXT NOT NULL DEFAULT 'verified' CHECK (status IN ('verified', 'error')),
  last_error TEXT,
  verified_at TIMESTAMPTZ,
  checked_at TIMESTAMPTZ,
  connected_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE wordpress_changes (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('regular_price', 'sale_price', 'stock_quantity', 'product_status', 'order_status')),
  target_type TEXT NOT NULL CHECK (target_type IN ('product', 'order')),
  target_id BIGINT NOT NULL,
  target_name TEXT,
  before_value TEXT,
  after_value TEXT,
  reasoning TEXT,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'applying', 'applied', 'rejected', 'failed', 'stale')),
  source TEXT NOT NULL DEFAULT 'owner' CHECK (source IN ('owner', 'cloudy', 'mcp')),
  result TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  decided_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX wordpress_changes_business_idx ON wordpress_changes (business_id, status, id DESC);

CREATE TABLE telegram_connections (
  business_id BIGINT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  token_enc TEXT NOT NULL,
  token_hint TEXT,
  bot_id BIGINT NOT NULL UNIQUE,
  bot_username TEXT NOT NULL,
  bot_name TEXT,
  hook_path TEXT NOT NULL UNIQUE CHECK (hook_path ~ '^[A-Za-z0-9_-]{24,64}$'),
  hook_secret_hash TEXT NOT NULL,
  webhook_status TEXT NOT NULL DEFAULT 'not_set' CHECK (webhook_status IN ('set', 'not_set', 'error')),
  webhook_detail TEXT,
  link_code_hash TEXT,
  link_code_expires_at TIMESTAMPTZ,
  notify_orders BOOLEAN NOT NULL DEFAULT true,
  notify_tasks BOOLEAN NOT NULL DEFAULT true,
  notify_approvals BOOLEAN NOT NULL DEFAULT true,
  notify_since TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'verified' CHECK (status IN ('verified', 'error')),
  last_error TEXT,
  verified_at TIMESTAMPTZ,
  connected_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE telegram_chats (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  chat_id BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('alerts', 'customer')),
  first_name TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked', 'stopped', 'removed')),
  linked_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, chat_id),
  UNIQUE (business_id, id)
);

CREATE TABLE telegram_messages (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  chat_ref BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('alert', 'customer', 'test')),
  batch_id TEXT,
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 4000),
  status TEXT NOT NULL CHECK (status IN ('proposed', 'queued', 'sent', 'failed', 'rejected', 'skipped')),
  source TEXT NOT NULL DEFAULT 'system' CHECK (source IN ('system', 'owner', 'cloudy', 'mcp')),
  idempotency_key TEXT,
  attempts INT NOT NULL DEFAULT 0,
  error TEXT,
  telegram_message_id BIGINT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  approved_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, idempotency_key),
  -- The chat must belong to the same business as the message (enforced by the database, not only the code).
  FOREIGN KEY (business_id, chat_ref) REFERENCES telegram_chats (business_id, id) ON DELETE CASCADE
);
CREATE INDEX telegram_messages_business_idx ON telegram_messages (business_id, id DESC);
CREATE INDEX telegram_messages_queue_idx ON telegram_messages (status, id) WHERE status = 'queued';
