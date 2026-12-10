-- Self-service registration: owner emails before a free trial ends (once each), and the business
-- verification status a future verified-business badge will use (docs/business-verification-roadmap.md).
-- Additive only: no existing row changes meaning; every existing business starts as 'unverified'.
CREATE TABLE IF NOT EXISTS trial_reminders (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  threshold TEXT NOT NULL CHECK (threshold IN ('7d', '3d', '0d')),
  ends_on DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed', 'no_owner')),
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, threshold, ends_on)
);

-- No identity documents are collected: only the outcome a Super Admin (later, a verification provider) records.
ALTER TABLE businesses
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified', 'pending', 'verified', 'rejected')),
  ADD COLUMN IF NOT EXISTS verification_updated_at TIMESTAMPTZ;
