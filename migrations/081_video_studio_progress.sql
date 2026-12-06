-- Video studio, part 2: progress of a running job (0 to 1, written by the worker while FFmpeg runs) and when
-- it was last reported, so the page can show how far a render is and the worker can tell a live job from one
-- cut off by a restart.
ALTER TABLE video_jobs
  ADD COLUMN progress REAL NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 1),
  ADD COLUMN progress_at TIMESTAMPTZ;
-- The fair queue picks the business whose last job started longest ago (one business cannot hold the worker).
CREATE INDEX video_jobs_business_started_idx ON video_jobs (business_id, started_at DESC);
