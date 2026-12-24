CREATE INDEX IF NOT EXISTS price_region_amount ON price (region_id, amount, product_id);
CREATE INDEX IF NOT EXISTS product_tombstone_handle ON product (handle) WHERE doc IS NULL AND handle IS NOT NULL;
