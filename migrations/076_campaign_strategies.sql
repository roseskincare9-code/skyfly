-- Claudia (the strategist inside Cloudy): a business's campaign strategy, built from an inspection of the
-- business (products, offer, landing pages, tracking, ad accounts, campaigns, history) and its approved Buyer
-- Research, Audience Plan and Buyer Quality. Updating a strategy changes the same row (version + 1) and keeps
-- earlier versions in `previous`. Nothing here is created in Meta: approved strategies become drafts only.
CREATE TABLE campaign_strategies (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  focus TEXT CHECK (focus IS NULL OR length(focus) <= 500),
  product_id BIGINT REFERENCES products(id) ON DELETE SET NULL,
  research_id BIGINT REFERENCES research_reports(id) ON DELETE SET NULL,
  audience_plan_id BIGINT REFERENCES audience_plans(id) ON DELETE SET NULL,
  engine TEXT,
  inspection JSONB,
  result JSONB,
  previous JSONB NOT NULL DEFAULT '[]',
  error TEXT,
  model TEXT,
  usage JSONB,
  approved_at TIMESTAMPTZ,
  approved_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX campaign_strategies_business ON campaign_strategies (business_id, updated_at DESC);
