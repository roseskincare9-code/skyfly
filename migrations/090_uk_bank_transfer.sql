-- UK bank transfer checkout (first used by the Laros UK Campaign page, larose-uk, which leaves Stripe).
-- Additive only: no existing order, payment, product or other page changes.
--   * A page with bank details (landing_pages.bank_transfer) takes its orders as "bank_transfer": the customer
--     sees the details, transfers the money with the order number as the reference, then submits the order.
--   * The order is then "pending" (shown as Awaiting verification) until an owner or manager confirms
--     (paid = Payment confirmed) or rejects it (failed = Payment rejected). A receipt never confirms anything.
--   * Dispatch date and tracking details are recorded on the order.

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('cod', 'stripe', 'paypal', 'bank_transfer'));

ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reference TEXT;          -- what the customer was told to use (the order number)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reported_at TIMESTAMPTZ; -- when the customer said "I have made payment"
ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatched_on DATE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_carrier TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_url TEXT;

-- The bank account a page's customers pay into: { bank, accountName, sortCode, accountNumber, currency }.
ALTER TABLE landing_pages ADD COLUMN IF NOT EXISTS bank_transfer JSONB;

-- Payment receipts a customer uploads (images or PDF, up to 5 MB each, at most 3 per order). Only the
-- business's own team can open them, from the order page.
CREATE TABLE IF NOT EXISTS order_receipts (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_receipts_order_idx ON order_receipts (order_id);

-- The Laros UK Campaign page (Larose Natural Skincare Nigeria): Halifax account, GBP.
UPDATE landing_pages lp
   SET bank_transfer = '{"bank":"HALIFAX","accountName":"OM OLOLA FAGBIRE","sortCode":"11-10-41","accountNumber":"24688964","currency":"GBP"}'::jsonb,
       updated_at = now()
  FROM businesses b
 WHERE b.id = lp.business_id AND b.slug = 'larose-nigeria' AND lp.slug = 'larose-uk' AND lp.bank_transfer IS NULL;
