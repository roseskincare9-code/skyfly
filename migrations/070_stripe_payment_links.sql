-- Stripe Payment Links on a business's OWN Stripe account (buy.stripe.com links it made itself, e.g. the
-- Laros UK Campaign page). Additive only: no existing order, payment, pixel or page is changed.
--   * The business adds one webhook endpoint in its Stripe dashboard pointing at
--     /webhooks/stripe/payment-links/<token>; Stripe signs every event with that endpoint's own signing
--     secret (whsec_…), which the owner pastes into Skyfly. It is stored encrypted (SKYFLY_ENCRYPTION_KEY),
--     like pixel access tokens. No Stripe API key is stored or needed.
--   * A signed "checkout.session.completed" (or async payment succeeded) whose client_reference_id is a
--     Skyfly order reference of that same business marks the order Paid, only if the payment is complete
--     and the amount and currency equal the order's. Live events apply to real orders only; Stripe test-mode
--     events apply to test orders only. Every event is applied once; every outcome is recorded.
CREATE TABLE IF NOT EXISTS stripe_link_webhooks (
  business_id BIGINT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,            -- random part of the endpoint URL (the signature is what authenticates)
  signing_secret_enc TEXT,               -- the endpoint's signing secret (whsec_…), encrypted; NULL until saved
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_at TIMESTAMPTZ,             -- last event whose signature was verified
  last_event_type TEXT,
  last_livemode BOOLEAN,
  last_outcome TEXT
);

-- One row per verified payment event: what Stripe confirmed and what Skyfly did with it.
CREATE TABLE IF NOT EXISTS stripe_link_payments (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  order_id BIGINT REFERENCES orders(id) ON DELETE SET NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  session_id TEXT,
  payment_intent TEXT,
  payment_link TEXT,
  client_reference_id TEXT,
  livemode BOOLEAN NOT NULL,
  amount_minor BIGINT,
  currency TEXT,
  outcome TEXT NOT NULL,                 -- paid, already_paid, mismatch_amount, mismatch_currency, no_matching_order, …
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, event_id)
);
CREATE INDEX IF NOT EXISTS stripe_link_payments_business_idx ON stripe_link_payments (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stripe_link_payments_order_idx ON stripe_link_payments (order_id);
