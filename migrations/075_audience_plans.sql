-- Audience Intelligence (Cloudy): a business's audience plan. Updating a plan changes the same row (version + 1)
-- and keeps the earlier versions in `previous`, so research is revisited instead of duplicated. meta_check holds
-- what Skyfly verified in Meta (interest/behaviour options and sizes, existing audiences, reach estimates) or
-- that a Meta connection is needed for that.
CREATE TABLE audience_plans (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  focus TEXT CHECK (focus IS NULL OR length(focus) <= 500),
  product_id BIGINT REFERENCES products(id) ON DELETE SET NULL,
  research_id BIGINT REFERENCES research_reports(id) ON DELETE SET NULL,
  connected BOOLEAN NOT NULL DEFAULT false,
  ad_account_id TEXT,
  result JSONB,
  meta_check JSONB,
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
CREATE INDEX audience_plans_business ON audience_plans (business_id, updated_at DESC);
