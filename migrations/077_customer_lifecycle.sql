-- Customer lifecycle on the existing email automations (no second messaging system):
--   welcome   = days after a customer's FIRST order (welcome and product-education journeys)
--   abandoned = days after a checkout was abandoned (only with the customer's marketing consent)
-- product_id: optional; the automation then applies only to orders containing that product (product
-- education and replenishment reminders per product).
-- email_messages.checkout_session_id: an abandoned-checkout email belongs to a checkout, not an order.
ALTER TABLE email_automations DROP CONSTRAINT email_automations_kind_check;
ALTER TABLE email_automations ADD CONSTRAINT email_automations_kind_check CHECK (kind IN ('processing', 'post_purchase', 'unpaid', 'winback', 'welcome', 'abandoned'));
ALTER TABLE email_automations DROP CONSTRAINT email_automations_anchor_check;
ALTER TABLE email_automations ADD CONSTRAINT email_automations_anchor_check
  CHECK (anchor IN ('processing_since', 'order_date', 'delivered_date', 'unpaid_since', 'last_order', 'first_order', 'abandoned_at'));
ALTER TABLE email_automations ADD CONSTRAINT email_automations_welcome_anchor CHECK ((kind = 'welcome') = (anchor = 'first_order'));
ALTER TABLE email_automations ADD CONSTRAINT email_automations_abandoned_anchor CHECK ((kind = 'abandoned') = (anchor = 'abandoned_at'));
ALTER TABLE email_automations ADD COLUMN product_id BIGINT REFERENCES products(id) ON DELETE SET NULL;
ALTER TABLE email_automations ADD CONSTRAINT email_automations_product_scope CHECK (product_id IS NULL OR kind NOT IN ('abandoned', 'unpaid'));

ALTER TABLE email_messages ADD COLUMN checkout_session_id BIGINT REFERENCES checkout_sessions(id) ON DELETE SET NULL;
CREATE INDEX email_messages_checkout_idx ON email_messages (checkout_session_id) WHERE checkout_session_id IS NOT NULL;

DROP TRIGGER IF EXISTS same_business_product_id ON email_automations;
CREATE TRIGGER same_business_product_id BEFORE INSERT OR UPDATE OF product_id ON email_automations
  FOR EACH ROW EXECUTE FUNCTION skyfly_same_business('product_id', 'products', '', '');
DROP TRIGGER IF EXISTS same_business_checkout_session_id ON email_messages;
CREATE TRIGGER same_business_checkout_session_id BEFORE INSERT OR UPDATE OF checkout_session_id ON email_messages
  FOR EACH ROW EXECUTE FUNCTION skyfly_same_business('checkout_session_id', 'checkout_sessions', '', '');
