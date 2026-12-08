-- One-time test registration links: while public registration is by invitation only, a Super Admin can create a
-- link that opens the real public registration (bot check, email confirmation, guided setup) for ONE registration,
-- so the whole journey can be tested in production before registration is opened to everyone. Only a hash of the
-- link is stored; it expires after 24 hours, works once and can be revoked while unused. Additive only.
CREATE TABLE IF NOT EXISTS signup_test_links (
  id                bigserial PRIMARY KEY,
  token_hash        text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_by        bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  used_at           timestamptz,
  used_by           bigint REFERENCES users(id) ON DELETE SET NULL,
  revoked_at        timestamptz,
  revoked_by        bigint REFERENCES users(id) ON DELETE SET NULL,
  expiry_logged_at  timestamptz -- when its expiry (unused) was written to the audit log
);
