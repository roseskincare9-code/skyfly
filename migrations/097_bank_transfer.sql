-- Bank transfer orders (e.g. a GBP page paid into the business's own receiving account). Additive only:
-- existing orders keep their payment method and status.
--   * A page may show bank transfer instructions (landing_pages.bank_transfer: the receiving details, which
--     packages may be paid this way, the methods offered and the page's own WhatsApp number). NULL = none.
--   * A bank transfer order is saved as payment_method 'bank_transfer', payment status 'unpaid' ("Awaiting payment").
--   * The customer's one button, "I HAVE PAID — CONFIRM MY ORDER", only records the request on the order
--     (payment status 'pending', shown as "Payment confirmation requested", with the time of the first request and
--     how many times it was pressed) and opens WhatsApp. It never marks the order paid.
--   * Only an owner or manager, after checking that the money arrived, sets it to Paid ("Payment verified") or Failed.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('cod', 'stripe', 'paypal', 'paystack', 'bank_transfer'));

ALTER TABLE landing_pages ADD COLUMN IF NOT EXISTS bank_transfer JSONB;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_confirmation_requested_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_confirmation_last_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_confirmation_requests INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS orders_transfer_requested_idx ON orders (business_id)
  WHERE payment_method = 'bank_transfer' AND payment_status = 'pending';
