-- 1. Cloudy usage accounting: one row per Cloudy message, reserved BEFORE the AI call under a per-business lock
--    (services/entitlements.js reserveCloudyMessage), so simultaneous requests can never exceed the daily allowance.
--    A failed AI call releases its row. Counted over a rolling 24 hours.
CREATE TABLE IF NOT EXISTS cloudy_usage (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  user_id BIGINT REFERENCES users (id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('ask', 'onboarding', 'director')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cloudy_usage_business_time ON cloudy_usage (business_id, created_at DESC);

-- 2. Free introductory access: the default for NEW registrations becomes 90 days (owner decision, 10 Dec 2026).
--    Only the value seeded by migration 012 (7) is changed; a different value a Super Admin chose is kept.
--    Existing businesses keep their own trial dates (stored on each business). The change is recorded as a
--    platform setting (not an audit row: a backup restored into a freshly migrated database must not collide).
WITH changed AS (
  UPDATE platform_settings SET value = '90'::jsonb, updated_at = now()
   WHERE key = 'trial_days' AND value = '7'::jsonb
  RETURNING key
)
INSERT INTO platform_settings (key, value)
SELECT 'trial_days_default_changed', jsonb_build_object('from', 7, 'to', 90, 'via', 'migration 091', 'at', now()) FROM changed
ON CONFLICT (key) DO NOTHING;
INSERT INTO platform_settings (key, value) VALUES ('trial_days', '90'::jsonb) ON CONFLICT (key) DO NOTHING;
