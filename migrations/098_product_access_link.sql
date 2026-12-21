-- Private access link per digital product (ScaleForge Business Hub's courses: each course's Telegram group or
-- channel invitation). Shown as a "Join your training" button and emailed only after a verified payment, never on
-- a public page. Additive only: one nullable column; nothing is rewritten.
ALTER TABLE products ADD COLUMN IF NOT EXISTS access_url TEXT;
DO $$ BEGIN
  ALTER TABLE products ADD CONSTRAINT products_access_url_telegram
    CHECK (access_url IS NULL OR (length(access_url) <= 300 AND access_url ~ '^https://(t\.me|telegram\.me)/[A-Za-z0-9_+/-]+$'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
