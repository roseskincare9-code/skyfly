-- Signed-in phones for the Skyfly mobile app (/api/v1). Only hashes of the tokens are stored. A short-lived
-- access token and a rotating refresh token per device; every device is listed for its user and can be signed
-- out remotely. Using an already-rotated refresh token again (a stolen copy) revokes the whole device session.
CREATE TABLE mobile_sessions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name text NOT NULL DEFAULT 'Phone' CHECK (length(device_name) <= 80),
  platform text NOT NULL DEFAULT 'unknown' CHECK (platform IN ('ios', 'android', 'unknown')),
  access_hash text NOT NULL UNIQUE,
  access_expires_at timestamptz NOT NULL,
  refresh_hash text NOT NULL UNIQUE,
  previous_refresh_hash text,
  refresh_expires_at timestamptz NOT NULL,
  push_token text CHECK (push_token IS NULL OR length(push_token) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_reason text
);
CREATE INDEX mobile_sessions_user ON mobile_sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX mobile_sessions_previous ON mobile_sessions (previous_refresh_hash) WHERE previous_refresh_hash IS NOT NULL;
