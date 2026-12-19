-- Training sales (ScaleForge Business Hub): naira payments through the business's own Paystack account, digital
-- products (no delivery address) and enrolments. Additive only: no existing row is changed or removed.
--
--  * orders.payment_method / payment_transactions.provider: 'paystack' added to the allowed values.
--    An order paid with Paystack becomes Paid only through payments.markPaid(), from Paystack's signed webhook or
--    Skyfly's own server-to-server verification of the order's reference (never from the customer's return page).
--  * landing_pages.digital: the page sells something delivered online (training): the checkout asks for no
--    delivery address and charges no delivery fee.
--  * products.image_url: optional cover image (https URL or a path on the product's landing page).
--  * enrolments: one per (order, training), created only when the order is confirmed Paid. Access is never
--    granted for an unpaid order; a refund revokes it. Lessons, downloads and completion tracking hang off this
--    table later (completed_at, progress).

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('cod', 'stripe', 'paypal', 'paystack'));

ALTER TABLE payment_transactions DROP CONSTRAINT IF EXISTS payment_transactions_provider_check;
ALTER TABLE payment_transactions ADD CONSTRAINT payment_transactions_provider_check CHECK (provider IN ('stripe', 'paypal', 'paystack'));

-- A training order has no delivery address (''): allowed by the database; the application still requires an address
-- on every page that is not digital.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_address_check;
ALTER TABLE orders ADD CONSTRAINT orders_address_check CHECK (address = '' OR (length(address) >= 5 AND length(address) <= 500));

ALTER TABLE landing_pages ADD COLUMN IF NOT EXISTS digital BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url TEXT;
DO $$ BEGIN
  ALTER TABLE products ADD CONSTRAINT products_image_url_check CHECK (image_url IS NULL OR (length(image_url) <= 500 AND image_url ~ '^(https://|/|[A-Za-z0-9._-])'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS enrolments (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id BIGINT REFERENCES products(id) ON DELETE SET NULL,
  product_code TEXT NOT NULL,
  product_name TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  email TEXT,
  phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  access_token TEXT NOT NULL UNIQUE,          -- for the customer's future access link; never shown in lists
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  completed_at TIMESTAMPTZ,                   -- course completion (future)
  progress JSONB NOT NULL DEFAULT '{}'::jsonb, -- lesson progress (future)
  UNIQUE (order_id, product_code)
);
CREATE INDEX IF NOT EXISTS enrolments_business_idx ON enrolments (business_id, granted_at DESC);
CREATE INDEX IF NOT EXISTS enrolments_product_idx ON enrolments (business_id, product_code);

-- Same tenant guard as migration 038: an enrolment may only point at its own business's order and product.
DROP TRIGGER IF EXISTS same_business_order_id ON enrolments;
CREATE TRIGGER same_business_order_id BEFORE INSERT OR UPDATE OF order_id ON enrolments
  FOR EACH ROW EXECUTE FUNCTION skyfly_same_business('order_id', 'orders', '', '');
DROP TRIGGER IF EXISTS same_business_product_id ON enrolments;
CREATE TRIGGER same_business_product_id BEFORE INSERT OR UPDATE OF product_id ON enrolments
  FOR EACH ROW EXECUTE FUNCTION skyfly_same_business('product_id', 'products', '', '');
