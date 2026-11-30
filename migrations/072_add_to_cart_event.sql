-- AddToCart becomes a Skyfly event a tracking ID can receive (sent only when the customer chooses a product or
-- package, never on page load). Existing tracking IDs keep exactly the events they have: the owner ticks
-- AddToCart per ID. Only the allowed list (CHECK) is widened; no row changes.
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT con.conname FROM pg_constraint con JOIN pg_class t ON t.oid = con.conrelid
            WHERE t.relname = 'tracking_pixels' AND con.contype = 'c' AND pg_get_constraintdef(con.oid) LIKE '%events%' LOOP
    EXECUTE format('ALTER TABLE tracking_pixels DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE tracking_pixels ADD CONSTRAINT tracking_pixels_events_check
  CHECK (events <@ ARRAY['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout', 'Lead', 'Purchase']);
