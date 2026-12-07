-- Plan payments can be refunded or reversed at Paystack: the payment is marked as such (with the amount and when),
-- and a full refund takes its paid period back off the subscription. Additive; no existing row changes.
ALTER TABLE subscription_payments DROP CONSTRAINT IF EXISTS subscription_payments_status_check;
ALTER TABLE subscription_payments ADD CONSTRAINT subscription_payments_status_check
  CHECK (status IN ('pending', 'success', 'failed', 'abandoned', 'refunded', 'partially_refunded'));
ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS refunded_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
