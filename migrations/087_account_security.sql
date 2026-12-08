-- Phase 2 (email and bot protection): account security. Additive only; no existing row is changed.

-- Which accounts must confirm their email before using Skyfly: only accounts created by public self-registration
-- while Skyfly's email sender is on (set at registration). Accounts made by invitation, by a Super Admin or before
-- this change keep working exactly as before when the sender is switched on: they are never locked out.
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_verify boolean NOT NULL DEFAULT false;

-- The "Welcome to Skyfly" email is sent once, after the email is confirmed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_sent_at timestamptz;

-- Browsers an account has signed in from (only a hash of a random cookie value; no IP or fingerprint), so a
-- sign-in from a new browser can be reported to the account's email ("New sign-in to your Skyfly account").
CREATE TABLE IF NOT EXISTS user_devices (
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_hash  text   NOT NULL CHECK (device_hash ~ '^[0-9a-f]{64}$'),
  label        text   NOT NULL DEFAULT '' CHECK (char_length(label) <= 80),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_hash)
);
