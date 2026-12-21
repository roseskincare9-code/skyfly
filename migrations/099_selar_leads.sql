-- Selar checkout for digital products (ScaleForge Business Hub) and the leads captured before it.
-- Additive only: no existing row is changed or removed.
--
--  * products.external_checkout_url: the product's own Selar checkout (https://selar.com/<code>). When set, the
--    page's Enrol button takes the customer's contact details and then sends them to this checkout. Selar takes the
--    payment and gives the course access; Skyfly creates no order, enrols nobody and never counts a purchase.
--  * page_leads: one row per customer sent to an external checkout. A lead is NOT a paid customer: it becomes
--    "paid" only when a team member marks it after checking the payment on Selar (recorded with who and when).
ALTER TABLE products ADD COLUMN IF NOT EXISTS external_checkout_url TEXT;
DO $$ BEGIN
  ALTER TABLE products ADD CONSTRAINT products_external_checkout_url_selar
    CHECK (external_checkout_url IS NULL OR (length(external_checkout_url) <= 200 AND external_checkout_url ~ '^https://selar\.(com|co)/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)?$'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS page_leads (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  landing_page_id BIGINT REFERENCES landing_pages(id) ON DELETE SET NULL,
  product_id BIGINT REFERENCES products(id) ON DELETE SET NULL,
  product_code TEXT NOT NULL,
  product_name TEXT NOT NULL,
  price_minor BIGINT NOT NULL,
  currency TEXT NOT NULL,
  customer_name TEXT NOT NULL CHECK (length(customer_name) BETWEEN 2 AND 120),
  phone TEXT NOT NULL CHECK (length(phone) BETWEEN 7 AND 40),
  email TEXT NOT NULL CHECK (email = lower(email) AND length(email) <= 200),
  marketing_consent BOOLEAN NOT NULL DEFAULT false,
  consent_at TIMESTAMPTZ,
  provider TEXT NOT NULL DEFAULT 'selar' CHECK (provider IN ('selar')),
  checkout_url TEXT NOT NULL,
  -- checkout_opened: details saved and the customer sent to the checkout (payment NOT confirmed).
  -- paid_confirmed: a team member checked the payment on Selar. not_paid: checked, no payment.
  status TEXT NOT NULL DEFAULT 'checkout_opened' CHECK (status IN ('checkout_opened', 'paid_confirmed', 'not_paid')),
  checkout_opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status_changed_at TIMESTAMPTZ,
  status_changed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  status_note TEXT CHECK (status_note IS NULL OR length(status_note) <= 200),
  utm_source TEXT CHECK (utm_source IS NULL OR length(utm_source) <= 100),
  utm_medium TEXT CHECK (utm_medium IS NULL OR length(utm_medium) <= 100),
  utm_campaign TEXT CHECK (utm_campaign IS NULL OR length(utm_campaign) <= 150),
  utm_content TEXT CHECK (utm_content IS NULL OR length(utm_content) <= 150),
  utm_term TEXT CHECK (utm_term IS NULL OR length(utm_term) <= 150),
  fbclid TEXT CHECK (fbclid IS NULL OR length(fbclid) <= 500),
  referrer TEXT CHECK (referrer IS NULL OR length(referrer) <= 500),
  is_test BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS page_leads_business_created_idx ON page_leads (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS page_leads_business_email_idx ON page_leads (business_id, email, product_code);

-- Tenant guard (see 038): a lead may only point at its own business's page and product.
DROP TRIGGER IF EXISTS same_business_landing_page_id ON page_leads;
CREATE TRIGGER same_business_landing_page_id BEFORE INSERT OR UPDATE OF landing_page_id ON page_leads
  FOR EACH ROW EXECUTE FUNCTION skyfly_same_business('landing_page_id', 'landing_pages', '', '');
DROP TRIGGER IF EXISTS same_business_product_id ON page_leads;
CREATE TRIGGER same_business_product_id BEFORE INSERT OR UPDATE OF product_id ON page_leads
  FOR EACH ROW EXECUTE FUNCTION skyfly_same_business('product_id', 'products', '', '');
