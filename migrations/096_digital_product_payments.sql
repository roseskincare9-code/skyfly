-- Reusable payment settings for digital products (ScaleForge Business Hub's courses and future products), and
-- refund tracking for Paystack payments without the account's webhook (the Paystack account is shared with Larose
-- Skincare, whose webhook is not changed). Additive only: new columns with safe defaults; nothing is rewritten.

-- Per product: which payment methods the checkout offers (Paystack on by default, as today; Payoneer off until it
-- is set up), a confirmation message, and the private access instructions (a course link or how to join) shown to
-- the customer only after the payment is verified, never on a public page.
ALTER TABLE products ADD COLUMN IF NOT EXISTS paystack_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE products ADD COLUMN IF NOT EXISTS payoneer_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN IF NOT EXISTS confirmation_message TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS access_instructions TEXT;
DO $$ BEGIN
  ALTER TABLE products ADD CONSTRAINT products_confirmation_message_check CHECK (confirmation_message IS NULL OR length(confirmation_message) <= 1000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE products ADD CONSTRAINT products_access_instructions_check CHECK (access_instructions IS NULL OR length(access_instructions) <= 2000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- When Skyfly last asked Paystack about refunds of this payment (refunds made in the Paystack dashboard are found
-- by asking about Skyfly's own payments only).
ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS refund_checked_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS payment_transactions_refund_check_idx ON payment_transactions (refund_checked_at NULLS FIRST)
  WHERE provider = 'paystack' AND kind = 'payment' AND status = 'succeeded';

-- When the customer was sent their access email (once per order).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS access_emailed_at TIMESTAMPTZ;
