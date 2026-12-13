-- W6: business-bound credential encryption (docs/credential-encryption.md).
-- Additive only: no stored credential is read, changed or removed here. Re-encryption is a separate, resumable
-- step run from Platform admin → Credentials (src/services/credentialMigration.js).

-- 1. A credential record identifier for every live credential table. Each NEW secret gets a new random ID (the
--    application sets it whenever a secret is saved); it is part of the encryption's authenticated data, so a
--    ciphertext only opens in the record it was written for. Existing rows get one now.
ALTER TABLE email_settings ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE telegram_connections ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE wordpress_connections ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE stripe_link_webhooks ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE ad_connections ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE meta_oauth_grants ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE tracking_pixels ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;
ALTER TABLE sheet_connections ADD COLUMN cred_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE;

-- 2. Revoked credential records. When a secret is replaced (new cred_id) or its row is deleted (disconnected), the
--    old ID is recorded here, and the database refuses any row that tries to use it again. So a revoked
--    credential's ciphertext (from an old backup, a log or a copy) can never be put back into service.
CREATE TABLE credential_revocations (
  cred_id UUID PRIMARY KEY,
  table_name TEXT NOT NULL,
  business_id BIGINT,                 -- no foreign key: the record outlives a deleted business on purpose
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE FUNCTION skyfly_credential_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF (TG_OP = 'INSERT' OR NEW.cred_id IS DISTINCT FROM OLD.cred_id)
       AND EXISTS (SELECT 1 FROM credential_revocations WHERE cred_id = NEW.cred_id) THEN
      RAISE EXCEPTION 'credential record was revoked' USING ERRCODE = 'check_violation';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.cred_id IS DISTINCT FROM OLD.cred_id THEN
      INSERT INTO credential_revocations (cred_id, table_name, business_id) VALUES (OLD.cred_id, TG_TABLE_NAME, OLD.business_id)
        ON CONFLICT (cred_id) DO NOTHING;
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO credential_revocations (cred_id, table_name, business_id) VALUES (OLD.cred_id, TG_TABLE_NAME, OLD.business_id)
    ON CONFLICT (cred_id) DO NOTHING;
  RETURN OLD;
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['email_settings', 'telegram_connections', 'wordpress_connections', 'stripe_link_webhooks',
                           'ad_connections', 'meta_oauth_grants', 'tracking_pixels', 'sheet_connections'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF cred_id OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION skyfly_credential_guard()',
                   t || '_credential_guard', t);
  END LOOP;
END $$;

-- 3. Migration state, one row per stored credential that was looked at. Never holds plaintext or keys:
--    old_value is the previous CIPHERTEXT, kept so the change can be undone until the migration is finalized.
CREATE TABLE credential_migration (
  id BIGSERIAL PRIMARY KEY,
  spec TEXT NOT NULL,                 -- a key of CREDENTIALS in src/lib/credentials.js
  row_key TEXT NOT NULL,              -- the row's primary key value
  business_id BIGINT,                 -- the owner recorded on the row (NULL for platform secrets)
  status TEXT NOT NULL CHECK (status IN ('migrated', 'quarantined', 'released', 'failed', 'rolled_back', 'finalized')),
  reason TEXT,                        -- a short code: upgraded_v1, rotated_key, sealed_plain, undecryptable, unknown_key, ...
  old_format TEXT,                    -- v1, v2 (older key) or plain
  old_value TEXT,                     -- previous ciphertext, until finalized; NULL for plain values (never stored)
  new_kid TEXT,
  attempts INT NOT NULL DEFAULT 1,
  reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (spec, row_key)
);
CREATE INDEX credential_migration_status ON credential_migration (status);
