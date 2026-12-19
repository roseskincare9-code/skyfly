-- Digital products (online training, downloads): nothing is delivered, so an order made only of digital
-- products needs no delivery address and gets no delivery fee. Additive only: every existing product stays
-- a physical product (false), so every existing page and order keeps exactly its current behaviour.
ALTER TABLE products ADD COLUMN is_digital BOOLEAN NOT NULL DEFAULT false;
