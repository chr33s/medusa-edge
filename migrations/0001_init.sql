-- Derived catalog projection; rebuildable via POST /admin/medusa-edge/projection.

-- Deleted/unpublished products keep a tombstone row (doc IS NULL) so late writes lose on seq.
CREATE TABLE product (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  handle TEXT,
  title TEXT,
  thumbnail TEXT,
  collection_id TEXT,
  created_at TEXT,
  doc TEXT
) WITHOUT ROWID;
CREATE UNIQUE INDEX product_handle ON product (handle) WHERE doc IS NOT NULL;
CREATE INDEX product_new ON product (created_at DESC, id) WHERE doc IS NOT NULL;
CREATE INDEX product_collection ON product (collection_id) WHERE doc IS NOT NULL;

CREATE TABLE price (
  region_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount REAL NOT NULL,
  original REAL NOT NULL,
  variants TEXT NOT NULL,
  PRIMARY KEY (product_id, region_id)
) WITHOUT ROWID;

CREATE TABLE product_translation (
  product_id TEXT NOT NULL,
  locale TEXT NOT NULL,
  doc TEXT NOT NULL,
  PRIMARY KEY (product_id, locale)
) WITHOUT ROWID;

-- kind: "channel" | "category" | "tag" | "value"
CREATE TABLE membership (
  kind TEXT NOT NULL,
  group_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  PRIMARY KEY (kind, group_id, product_id)
) WITHOUT ROWID;
CREATE INDEX membership_product ON membership (product_id);

-- Tracked variants only; available is capped at STOCK_CAP.
CREATE TABLE stock (
  variant_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  available INTEGER NOT NULL,
  PRIMARY KEY (variant_id, channel_id)
) WITHOUT ROWID;

-- kind: "region" | "collection" | "category" | "key" | "locale"
CREATE TABLE reference (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  doc TEXT NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;

CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

CREATE VIRTUAL TABLE product_fts USING fts5(product_id UNINDEXED, title, words, description, tokenize = "unicode61 remove_diacritics 2", prefix = '2 3');
