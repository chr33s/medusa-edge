CREATE TABLE IF NOT EXISTS variant (
  variant_id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS variant_product ON variant (product_id);

INSERT OR IGNORE INTO variant (variant_id, product_id)
SELECT v.value ->> 'id', p.id
FROM product p, json_each(p.doc, '$.variants') v
WHERE p.doc IS NOT NULL AND v.value ->> 'id' IS NOT NULL;
