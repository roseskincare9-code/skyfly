-- Paystack payment links for training sales (ScaleForge Business Hub).
--
-- A product can be paid through the owner's existing Paystack payment page (paystack.shop/pay/<slug> or
-- paystack.com/pay/<slug>) instead of a payment Skyfly opens through the API. The order is still saved in Skyfly
-- first; Skyfly then matches the verified Paystack payment (signed webhook, Skyfly's own verify call, or the
-- periodic check of recent payments) to it by payment link, exact amount and the customer's email.
--
--  * products.payment_link: the payment page address (https only, Paystack's own hosts only).
--  * paystack_link_payments: each verified Paystack payment that was made on one of the Hub's payment links,
--    once (UNIQUE reference): matched to its order, or kept for the owner to review when no Skyfly order
--    fits (for example a customer who paid on the link directly), or when two same-priced trainings could fit
--    ('ambiguous': nobody is enrolled until the owner decides). Payments on the same Paystack account that are
--    NOT the Hub's are never stored.
ALTER TABLE products ADD COLUMN IF NOT EXISTS payment_link TEXT;
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_payment_link_check;
ALTER TABLE products ADD CONSTRAINT products_payment_link_check
  CHECK (payment_link IS NULL OR payment_link ~ '^https://paystack\.(shop|com)/pay/[A-Za-z0-9_-]{2,100}$');
-- One link, one training: a payment on a link can never stand for two products.
CREATE UNIQUE INDEX IF NOT EXISTS products_payment_link_unique ON products (payment_link) WHERE payment_link IS NOT NULL;

CREATE TABLE IF NOT EXISTS paystack_link_payments (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  reference TEXT NOT NULL UNIQUE CHECK (length(reference) <= 200),
  paystack_id TEXT NOT NULL CHECK (length(paystack_id) <= 40),
  product_code TEXT NOT NULL CHECK (length(product_code) <= 300),  -- 'ambiguous': the candidate trainings, comma-separated
  link_slug TEXT NOT NULL CHECK (length(link_slug) <= 100),
  customer_name TEXT CHECK (length(customer_name) <= 200),
  email TEXT CHECK (length(email) <= 200),
  phone TEXT CHECK (length(phone) <= 40),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('test', 'live')),
  paid_at TIMESTAMPTZ,
  order_id BIGINT REFERENCES orders(id) ON DELETE SET NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('matched', 'unmatched', 'ambiguous')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS paystack_link_payments_business_idx ON paystack_link_payments (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS paystack_link_payments_order_idx ON paystack_link_payments (order_id) WHERE order_id IS NOT NULL;

DROP TRIGGER IF EXISTS same_business_order_id ON paystack_link_payments;
CREATE TRIGGER same_business_order_id BEFORE INSERT OR UPDATE OF order_id ON paystack_link_payments
  FOR EACH ROW EXECUTE FUNCTION skyfly_same_business('order_id', 'orders', '', '');
