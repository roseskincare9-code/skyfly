-- A landing page (and its products) can be priced in a currency other than the business's own, e.g. a
-- £ page for UK customers inside a ₦ business. NULL = the business's currency (every existing page and
-- product keeps exactly its current behaviour). Orders already record their own currency (orders.currency);
-- money totals are only ever added up within one currency.
ALTER TABLE landing_pages ADD COLUMN currency TEXT CHECK (currency ~ '^[A-Z]{3}$');
ALTER TABLE products ADD COLUMN currency TEXT CHECK (currency ~ '^[A-Z]{3}$');
