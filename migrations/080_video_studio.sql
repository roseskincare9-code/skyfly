-- Video studio: Skyfly analyses a business's uploaded videos and renders finished advertising variations with
-- FFmpeg in a separate background worker (src/worker.js). Everything stays in this database; nothing is sent
-- to an outside service by these tables' jobs.
--
--   ad_creatives (existing library): + 'audio' kind (music, owner-recorded voiceover); + review status (rendered
--     videos start as 'draft' and reach the Media Buyer only once the owner approves them; the owner's own
--     uploads count as approved, as before); + where a rendered video came from (source video, concept, format);
--     + the analysis of an uploaded video (scenes, strongest moments) and a poster / contact sheet.
--   video_concepts: one advertising idea for one business (cut list, captions, headline, CTA, formats).
--   video_jobs: the worker's queue (analyse one video, or render one concept in one format).
--   worker_heartbeats: the worker says it is alive, so pages can say honestly when it is not running.
ALTER TABLE ad_creatives DROP CONSTRAINT IF EXISTS ad_creatives_kind_check;
ALTER TABLE ad_creatives ADD CONSTRAINT ad_creatives_kind_check CHECK (kind IN ('image', 'video', 'logo', 'document', 'reference', 'audio'));

CREATE TABLE video_concepts (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  origin TEXT NOT NULL DEFAULT 'skyfly' CHECK (origin IN ('cloudy', 'skyfly', 'owner')),
  spec JSONB NOT NULL,
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'rendering', 'done', 'failed')),
  error TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX video_concepts_business_idx ON video_concepts (business_id, id DESC);
-- Composite keys: a row can only point to a row of the SAME business (enforced by the database).
ALTER TABLE video_concepts ADD CONSTRAINT video_concepts_id_business UNIQUE (id, business_id);
ALTER TABLE ad_creatives ADD CONSTRAINT ad_creatives_id_business UNIQUE (id, business_id);

ALTER TABLE ad_creatives
  ADD COLUMN review_status TEXT NOT NULL DEFAULT 'approved' CHECK (review_status IN ('draft', 'approved', 'rejected')),
  ADD COLUMN reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN reviewed_at TIMESTAMPTZ,
  ADD COLUMN source_creative_id BIGINT,
  ADD COLUMN concept_id BIGINT,
  ADD COLUMN format TEXT CHECK (format IS NULL OR format IN ('9x16', '4x5', '1x1')),
  ADD COLUMN duration_ms INTEGER,
  ADD COLUMN width INTEGER,
  ADD COLUMN height INTEGER,
  ADD COLUMN video_analysis JSONB,
  ADD COLUMN analyzed_at TIMESTAMPTZ,
  ADD COLUMN poster BYTEA,
  ADD COLUMN contact_sheet BYTEA;
ALTER TABLE ad_creatives
  ADD CONSTRAINT ad_creatives_source_same_business FOREIGN KEY (source_creative_id, business_id) REFERENCES ad_creatives (id, business_id) ON DELETE SET NULL (source_creative_id),
  ADD CONSTRAINT ad_creatives_concept_same_business FOREIGN KEY (concept_id, business_id) REFERENCES video_concepts (id, business_id) ON DELETE SET NULL (concept_id);
CREATE INDEX ad_creatives_concept_idx ON ad_creatives (concept_id) WHERE concept_id IS NOT NULL;

CREATE TABLE video_jobs (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('analyze', 'render')),
  creative_id BIGINT,
  concept_id BIGINT,
  format TEXT CHECK (format IS NULL OR format IN ('9x16', '4x5', '1x1')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  result_creative_id BIGINT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  locked_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  CHECK ((kind = 'analyze' AND creative_id IS NOT NULL) OR (kind = 'render' AND concept_id IS NOT NULL AND format IS NOT NULL)),
  FOREIGN KEY (creative_id, business_id) REFERENCES ad_creatives (id, business_id) ON DELETE CASCADE,
  FOREIGN KEY (concept_id, business_id) REFERENCES video_concepts (id, business_id) ON DELETE CASCADE,
  FOREIGN KEY (result_creative_id, business_id) REFERENCES ad_creatives (id, business_id) ON DELETE SET NULL (result_creative_id)
);
CREATE INDEX video_jobs_queue_idx ON video_jobs (status, id);
CREATE INDEX video_jobs_business_idx ON video_jobs (business_id, created_at DESC);
-- One waiting or running analysis per video, and one per concept and format.
CREATE UNIQUE INDEX video_jobs_one_analysis ON video_jobs (creative_id) WHERE kind = 'analyze' AND status IN ('queued', 'running');
CREATE UNIQUE INDEX video_jobs_one_render ON video_jobs (concept_id, format) WHERE kind = 'render' AND status IN ('queued', 'running');

CREATE TABLE worker_heartbeats (
  name TEXT PRIMARY KEY,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  info JSONB
);
