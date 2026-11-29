-- A page whose customers pay elsewhere (e.g. the owner's Stripe payment links) must not count a Purchase
-- when the order is merely saved: for its orders, every tracking ID counts Purchase only once the order is
-- marked Paid (server-side), and the browser never sends Purchase. Default false: every existing page keeps
-- exactly its current behaviour.
ALTER TABLE landing_pages ADD COLUMN purchase_on_payment BOOLEAN NOT NULL DEFAULT false;
