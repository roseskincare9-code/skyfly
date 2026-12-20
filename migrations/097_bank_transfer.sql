-- Bank transfer orders (e.g. a GBP page paid into the business's own receiving account). Additive only:
-- existing orders keep their payment method and status.
--   * A page may show bank transfer instructions (landing_pages.bank_transfer: the receiving details, which
--     packages are paid this way, the methods offered and the page's own WhatsApp number). NULL = none.
--   * A bank transfer order is saved as payment_method 'bank_transfer', payment status 'unpaid' (shown to the
--     customer as AWAITING PAYMENT). It becomes Paid ONLY when a person with the right role confirms, in the
--     dashboard, that the money arrived. A customer's "I have paid" form never changes the payment status.
--   * Each "I have paid" submission is kept (name, order number as typed, amount, reference, optional receipt),
--     with who confirmed or rejected it and when.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('cod', 'stripe', 'paypal', 'paystack', 'bank_transfer'));

ALTER TABLE landing_pages ADD COLUMN IF NOT EXISTS bank_transfer JSONB;

CREATE TABLE IF NOT EXISTS payment_submissions (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  payer_name TEXT NOT NULL,
  order_number TEXT NOT NULL,                 -- as the customer typed it (the order is identified by its private link)
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  payment_reference TEXT NOT NULL,
  receipt BYTEA,                              -- optional: JPEG, PNG, WebP or PDF, at most 5 MB
  receipt_type TEXT,
  receipt_name TEXT,
  receipt_size INTEGER,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'confirmed', 'rejected')),
  review_note TEXT,
  reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_submissions_order_idx ON payment_submissions (order_id, id);
CREATE INDEX IF NOT EXISTS payment_submissions_open_idx ON payment_submissions (business_id) WHERE status = 'submitted';
