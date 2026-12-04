-- Media Buyer phase 1. The owner chooses which Facebook Page, Instagram account and pixel (dataset) of each
-- ad account Skyfly's campaigns use (the Page and pixel columns already exist; Instagram is new: NULL = use the
-- chosen Page's Instagram account if it has one, 'none' = Facebook only). Builds keep the last status read back
-- from Meta (review, delivery) so a local draft, a paused build, an approved ad and a delivering campaign are
-- never confused. Additive only: no existing row changes.
ALTER TABLE ad_connections ADD COLUMN IF NOT EXISTS instagram_id TEXT;
ALTER TABLE ad_connections ADD COLUMN IF NOT EXISTS instagram_username TEXT;
ALTER TABLE ad_connections ADD COLUMN IF NOT EXISTS identity_chosen_at TIMESTAMPTZ;
ALTER TABLE ad_builds ADD COLUMN IF NOT EXISTS meta_sync JSONB;
ALTER TABLE ad_builds ADD COLUMN IF NOT EXISTS meta_synced_at TIMESTAMPTZ;
