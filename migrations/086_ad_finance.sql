-- Ad Finance Center, phase F1: each business's OWN saved advertising allocations, templates and finance viewers.
-- These are Skyfly's internal records only: nothing here moves money, changes a Meta budget or a spending limit.
-- Every row belongs to exactly one business (no pool shared between businesses). Additive: no existing data changes.

-- One saved amount per ad account of the business, in that account's own currency (integer minor units).
-- Kept when the account is disconnected (shown as "disconnected, excluded") until the owner removes it.
CREATE TABLE ad_finance_allocations (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  ad_account_id TEXT NOT NULL CHECK (ad_account_id ~ '^[0-9]{5,20}$'),
  -- The account's name and currency as verified on the business's Meta connection when the amount was saved:
  -- a later difference blocks the account until the owner checks it (prevents funding the wrong account).
  verified_name TEXT CHECK (verified_name IS NULL OR length(verified_name) <= 200),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0 AND amount_minor <= 10000000000000),
  period TEXT NOT NULL CHECK (period IN ('once', 'daily', 'weekly', 'monthly')),
  min_minor BIGINT CHECK (min_minor IS NULL OR min_minor >= 0),
  max_minor BIGINT CHECK (max_minor IS NULL OR max_minor >= 0),
  CHECK (min_minor IS NULL OR max_minor IS NULL OR min_minor <= max_minor),
  CHECK (min_minor IS NULL OR amount_minor >= min_minor),
  CHECK (max_minor IS NULL OR amount_minor <= max_minor),
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, ad_account_id)
);

-- Named sets of saved amounts ("Normal week", "Sale week") for recurring use, per business.
CREATE TABLE ad_finance_templates (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  items JSONB NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ad_finance_templates_name ON ad_finance_templates (business_id, lower(btrim(name)));

-- Managers the owner allowed to SEE the finance center (read-only). Removed automatically with the membership.
CREATE TABLE ad_finance_viewers (
  business_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  granted_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, user_id),
  FOREIGN KEY (business_id, user_id) REFERENCES business_members(business_id, user_id) ON DELETE CASCADE
);
