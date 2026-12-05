-- Buyer research (Cloudy): one row per research run, kept per business. A run that updates earlier research
-- points to it (parent_id), so the history of a research thread is kept. Results carry, for every finding,
-- its evidence type (a verified source, the business's own Skyfly data, an estimate or a hypothesis), its
-- confidence and its source links. Approved research is what Cloudy and the plan writer build campaigns from.
CREATE TABLE research_reports (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  parent_id BIGINT REFERENCES research_reports(id) ON DELETE SET NULL,
  question TEXT NOT NULL CHECK (length(question) BETWEEN 3 AND 1000),
  product_id BIGINT REFERENCES products(id) ON DELETE SET NULL,
  markets TEXT CHECK (markets IS NULL OR length(markets) <= 300),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  web_search BOOLEAN NOT NULL DEFAULT true,
  result JSONB,
  sources JSONB,
  meta_interests JSONB,
  error TEXT,
  model TEXT,
  usage JSONB,
  approved_at TIMESTAMPTZ,
  approved_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX research_reports_business ON research_reports (business_id, created_at DESC);
