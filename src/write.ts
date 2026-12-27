export const STOCK_CAP = 10
const CHUNK_BYTES = 500_000 // D1 parameter limit is 2 MB

import { parseJson } from "./json.ts"
import type { Json, ProductRecord, StockRow, ReferenceRow } from "./types.ts"

/** Monotonic sequence counter in D1 (seeded near epoch microseconds so rebuilt DBs stay ahead of stale writes). */
export async function takeSeq(db: D1Database): Promise<number> {
  const v = await db
    .prepare(`INSERT INTO state (key, value) VALUES ('seq', ?1) ON CONFLICT (key) DO UPDATE
    SET value = max(CAST(state.value AS INTEGER) + 1, CAST(excluded.value AS INTEGER)) RETURNING value`)
    .bind(String(Date.now() * 1000))
    .first("value")
  return Number(v)
}

const enc = new TextEncoder()
const utf8Bytes = (s: string) => enc.encode(s).byteLength

async function hashOf(value: unknown) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify(value))))
  let s = ""
  for (const b of bytes) {
    s += String.fromCharCode(b)
  }
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "").slice(0, 22)
}

function chunks<T>(items: Array<T>): Array<{ items: Array<T>; json: string }> {
  const out: Array<{ items: Array<T>; json: string }> = []
  let cur: Array<T> = []
  let parts: Array<string> = []
  let bytes = 2 // "[]"
  for (const x of items) {
    const s = JSON.stringify(x),
      size = utf8Bytes(s)
    if (parts.length && bytes + 1 + size > CHUNK_BYTES) {
      out.push({ items: cur, json: `[${parts.join(",")}]` })
      cur = []
      parts = []
      bytes = 2
    }
    cur.push(x)
    parts.push(s)
    bytes += size + (parts.length > 1 ? 1 : 0)
  }
  if (parts.length) {
    out.push({ items: cur, json: `[${parts.join(",")}]` })
  }
  return out
}

/** Moves the catalog version if `changed` holds. It goes in the batch that writes the data, so neither commits without the other. */
const bump = (db: D1Database, changed: string, ...args: Array<string | number>) =>
  db
    .prepare(`INSERT INTO state (key, value) SELECT 'version', ?${args.length + 1} WHERE ${changed} ON CONFLICT (key) DO UPDATE
    SET value = CAST(max(CAST(state.value AS INTEGER) + 1, CAST(excluded.value AS INTEGER)) AS TEXT) RETURNING value`)
    .bind(...args, String(Date.now()))

const DEPENDENTS = ["price", "membership", "product_fts", "product_translation", "variant"]

export async function writeProducts(
  db: D1Database,
  { seq, ids, records }: { seq: number; ids: Array<string>; records: Array<ProductRecord> },
): Promise<{ changed: Array<string>; removed: Array<string>; unchanged: number }> {
  const found = new Map(await Promise.all(records.map(async r => [r.doc.id, { ...r, hash: await hashOf(r) }] as const)))
  // Advance seq on unchanged rows so older in-flight writes lose.
  const same = new Set<string>(),
    stale = new Set<string>()
  for (const { json } of chunks([...found.values()].map(r => [r.doc.id, r.hash]))) {
    const [eq, newer] = await db.batch<{ id: string }>([
      db
        .prepare(
          `UPDATE product SET seq = ?1 WHERE seq < ?1 AND EXISTS (SELECT 1 FROM json_each(?2) j WHERE j.value ->> 0 = product.id AND j.value ->> 1 = product.hash) RETURNING id`,
        )
        .bind(seq, json),
      db
        .prepare(`SELECT id FROM product WHERE seq >= ?1 AND id IN (SELECT value ->> 0 FROM json_each(?2))`)
        .bind(seq, json),
    ])
    for (const r of eq.results) {
      same.add(r.id)
    }
    for (const r of newer.results) {
      if (!same.has(r.id)) {
        stale.add(r.id)
      }
    }
  }
  const pending = [...found.values()].filter(r => !same.has(r.doc.id) && !stale.has(r.doc.id))

  const removed: Array<string> = []
  const gone = ids.filter(id => !found.has(id))
  const liveSql =
    "SELECT id FROM product WHERE doc IS NOT NULL AND seq < ?1 AND id IN (SELECT value FROM json_each(?2))"
  for (const { json: list } of chunks(gone)) {
    const [live] = await db.batch<{ id: string }>([
      db.prepare(liveSql).bind(seq, list),
      bump(db, `EXISTS (${liveSql})`, seq, list),
      // Tombstone even unseen IDs so late projections cannot resurrect them.
      db
        .prepare(
          "INSERT INTO product (id, seq, hash) SELECT value, ?1, '' FROM json_each(?2) WHERE true ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, hash = '', doc = NULL, handle = NULL WHERE excluded.seq > product.seq",
        )
        .bind(seq, list),
      db
        .prepare(
          `DELETE FROM stock WHERE variant_id IN (SELECT variant_id FROM variant WHERE product_id IN (SELECT id FROM product WHERE doc IS NULL AND seq = ?1 AND id IN (SELECT value FROM json_each(?2))))`,
        )
        .bind(seq, list),
      ...clear(db, seq, list),
    ])
    removed.push(...live.results.map(r => r.id))
  }

  const written: Array<string> = []
  const prepared = pending.map(({ doc, translations, ...r }) => ({
    id: doc.id,
    handle: doc.handle,
    title: doc.title,
    description: doc.description,
    doc: JSON.stringify(doc),
    variants: doc.variants.map(v => v.id),
    translations: Object.entries(translations ?? {}).map(([locale, d]) => ({ locale, doc: JSON.stringify(d) })),
    ...r,
  }))
  const won = "JOIN product p ON p.id = j.value ->> 'id' AND p.seq = ?1"
  for (const { json: all } of chunks(prepared)) {
    const [, ins] = await db.batch<{ id: string }>([
      // Displace older products holding a handle that moved to a product in this batch.
      db
        .prepare(`UPDATE product SET hash = '', doc = NULL WHERE doc IS NOT NULL AND product.seq < ?1
        AND EXISTS (SELECT 1 FROM json_each(?2) j LEFT JOIN product mine ON mine.id = j.value ->> 'id'
          WHERE j.value ->> 'handle' = product.handle AND j.value ->> 'id' <> product.id AND coalesce(mine.seq, 0) < ?1)`)
        .bind(seq, all),
      db
        .prepare(`INSERT INTO product (id, seq, hash, handle, title, thumbnail, collection_id, created_at, doc)
        SELECT value ->> 'id', ?1, value ->> 'hash', value ->> 'handle', value ->> 'title', value ->> 'thumbnail', value ->> 'collection_id', value ->> 'created_at', value ->> 'doc'
        FROM json_each(?2)
        WHERE NOT EXISTS (SELECT 1 FROM product other WHERE other.handle = value ->> 'handle' AND other.id <> value ->> 'id' AND other.doc IS NOT NULL AND other.seq >= ?1)
        ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, hash = excluded.hash, handle = excluded.handle, title = excluded.title, thumbnail = excluded.thumbnail,
          collection_id = excluded.collection_id, created_at = excluded.created_at, doc = excluded.doc WHERE excluded.seq > product.seq
        RETURNING id`)
        .bind(seq, all),
      db
        .prepare(`DELETE FROM stock WHERE variant_id IN (
        SELECT v.variant_id FROM variant v WHERE v.product_id IN (
          SELECT id FROM product WHERE doc IS NULL AND handle IS NOT NULL AND handle IN (SELECT value ->> 'handle' FROM json_each(?2))
        )
        UNION
        SELECT v.variant_id FROM variant v
        JOIN product p ON p.id = v.product_id AND p.seq = ?1
        JOIN json_each(?2) j ON j.value ->> 'id' = p.id
        WHERE NOT EXISTS (SELECT 1 FROM json_each(j.value -> 'variants') nv WHERE nv.value = v.variant_id))`)
        .bind(seq, all),
      ...clearForWrite(db, seq, all),
      db
        .prepare(`INSERT INTO price (product_id, region_id, currency, amount, original, variants)
        SELECT p.id, x.value ->> 'region_id', x.value ->> 'currency', x.value ->> 'amount', x.value ->> 'original', x.value -> 'variants' FROM json_each(?2) j ${won}, json_each(j.value -> 'prices') x`)
        .bind(seq, all),
      db
        .prepare(`INSERT OR IGNORE INTO membership (kind, group_id, product_id)
        SELECT 'channel', x.value, p.id FROM json_each(?2) j ${won}, json_each(j.value -> 'channels') x
        UNION ALL SELECT 'category', x.value, p.id FROM json_each(?2) j ${won}, json_each(j.value -> 'categories') x
        UNION ALL SELECT 'tag', x.value, p.id FROM json_each(?2) j ${won}, json_each(j.value -> 'tags') x
        UNION ALL SELECT 'value', x.value, p.id FROM json_each(?2) j ${won}, json_each(j.value -> 'values') x`)
        .bind(seq, all),
      db
        .prepare(`INSERT INTO product_translation (product_id, locale, doc)
        SELECT p.id, x.value ->> 'locale', x.value ->> 'doc' FROM json_each(?2) j ${won}, json_each(j.value -> 'translations') x`)
        .bind(seq, all),
      db
        .prepare(
          `INSERT INTO product_fts (product_id, title, words, description) SELECT p.id, p.title, j.value ->> 'words', j.value ->> 'description' FROM json_each(?2) j ${won}`,
        )
        .bind(seq, all),
      db
        .prepare(
          `INSERT OR REPLACE INTO variant (variant_id, product_id) SELECT x.value, p.id FROM json_each(?2) j ${won}, json_each(j.value -> 'variants') x`,
        )
        .bind(seq, all),
      db
        .prepare(
          `UPDATE product SET handle = NULL WHERE doc IS NULL AND handle IS NOT NULL AND handle IN (SELECT value ->> 'handle' FROM json_each(?1))`,
        )
        .bind(all),
      bump(db, `EXISTS (SELECT 1 FROM json_each(?2) j ${won})`, seq, all),
    ])
    for (const r of ins.results) {
      written.push(r.id)
    }
  }
  return { changed: written, removed, unchanged: same.size }
}
const clear = (db: D1Database, seq: number, list: string) =>
  DEPENDENTS.map(t =>
    db
      .prepare(
        `DELETE FROM ${t} WHERE product_id IN (SELECT id FROM product WHERE doc IS NULL AND seq = ?1 AND id IN (SELECT value FROM json_each(?2)))`,
      )
      .bind(seq, list),
  )
const clearForWrite = (db: D1Database, seq: number, all: string) =>
  DEPENDENTS.map(t =>
    db
      .prepare(`DELETE FROM ${t} WHERE product_id IN (
    SELECT id FROM product WHERE (seq = ?1 AND id IN (SELECT value ->> 'id' FROM json_each(?2)))
      OR (doc IS NULL AND handle IS NOT NULL AND handle IN (SELECT value ->> 'handle' FROM json_each(?2))))`)
      .bind(seq, all),
  )

export async function writeStock(
  db: D1Database,
  { seq, variantIds, rows }: { seq: number; variantIds: Array<string>; rows: Array<StockRow> },
): Promise<boolean> {
  const capped = rows.map(r => ({ ...r, available: Math.max(0, Math.min(r.available, STOCK_CAP)) }))
  const byVariant = new Map<string, Array<StockRow>>()
  for (const r of capped) {
    let list = byVariant.get(r.variant_id)
    if (!list) {
      byVariant.set(r.variant_id, (list = []))
    }
    list.push(r)
  }
  const differs = `EXISTS (
    SELECT 1 FROM json_each(?2) j
    LEFT JOIN stock s ON s.variant_id = j.value ->> 'variant_id' AND s.channel_id = j.value ->> 'channel_id'
    WHERE NOT EXISTS (SELECT 1 FROM stock x WHERE x.variant_id = j.value ->> 'variant_id' AND x.seq > ?1)
      AND (s.available IS NULL OR s.available <> CAST(j.value ->> 'available' AS INTEGER))
  )`
  const diffSql = `SELECT ${differs} AS changed`
  const upsertSql = `INSERT INTO stock (variant_id, channel_id, seq, available)
    SELECT value ->> 'variant_id', value ->> 'channel_id', ?1, value ->> 'available' FROM json_each(?2)
    WHERE NOT EXISTS (SELECT 1 FROM stock s WHERE s.variant_id = value ->> 'variant_id' AND s.seq > ?1)
    ON CONFLICT (variant_id, channel_id) DO UPDATE SET seq = excluded.seq, available = excluded.available WHERE excluded.seq > stock.seq`
  // A row under channel '' (no key has it) keeps each variant's last seq, so an older write loses even when the newer one left no rows.
  const seenSql = `INSERT INTO stock (variant_id, channel_id, seq, available) SELECT value, '', ?1, 0 FROM json_each(?2) WHERE true
    ON CONFLICT (variant_id, channel_id) DO UPDATE SET seq = excluded.seq WHERE excluded.seq > stock.seq`
  const old = "FROM stock WHERE seq < ?1 AND variant_id IN (SELECT value FROM json_each(?2))"
  const deleteSql = `DELETE ${old} RETURNING channel_id`

  let changed = false
  const seenIds = new Set(variantIds)
  let idParts: Array<string> = []
  let rowParts: Array<string> = []
  let bytes = 4 // "[]" + "[]"
  const flush = async () => {
    if (!idParts.length) {
      return
    }
    const stmts: Array<D1PreparedStatement> = []
    const hasRows = rowParts.length > 0
    if (hasRows) {
      const rowsJson = `[${rowParts.join(",")}]`
      stmts.push(
        db.prepare(diffSql).bind(seq, rowsJson),
        bump(db, differs, seq, rowsJson),
        db.prepare(upsertSql).bind(seq, rowsJson),
      )
    }
    const idList = `[${idParts.join(",")}]`
    stmts.push(
      db.prepare(seenSql).bind(seq, idList),
      bump(db, `EXISTS (SELECT 1 ${old} AND channel_id <> '')`, seq, idList),
      db.prepare(deleteSql).bind(seq, idList),
    )
    const res = await db.batch<{ changed?: number; channel_id?: string }>(stmts)
    if (hasRows && res[0].results[0]?.changed === 1) {
      changed = true
    }
    const deleted = res.at(-1)?.results ?? []
    if (deleted.some(r => r.channel_id !== "")) {
      changed = true
    }
    idParts = []
    rowParts = []
    bytes = 4
  }
  for (const vid of seenIds) {
    const idJson = JSON.stringify(vid)
    const vRows = (byVariant.get(vid) ?? []).map(r => JSON.stringify(r))
    const addBytes = utf8Bytes(idJson) + 1 + vRows.reduce((n, s) => n + utf8Bytes(s) + 1, 0)
    if (idParts.length && bytes + addBytes > CHUNK_BYTES) {
      await flush()
    }
    idParts.push(idJson)
    for (const s of vRows) {
      rowParts.push(s)
    }
    bytes += addBytes
  }
  await flush()

  const extra = capped.filter(r => !seenIds.has(r.variant_id))
  for (const { json } of chunks(extra)) {
    const [diff] = await db.batch<{ changed?: number }>([
      db.prepare(diffSql).bind(seq, json),
      bump(db, differs, seq, json),
      db.prepare(upsertSql).bind(seq, json),
    ])
    if (diff.results[0]?.changed === 1) {
      changed = true
    }
  }
  return changed
}

/** Replaces the reference rows. With a seq (taken before the rows were read), a snapshot older than the last one applied is dropped. */
export async function writeReference(db: D1Database, rows: Array<ReferenceRow>, seq?: number) {
  const prepared = rows.map(r => ({ kind: r.kind, id: r.id, doc: JSON.stringify(r.doc) }))
  // Seqs are unique, so the state row holds this seq only if this snapshot is the newest (or the same one, sent again).
  const newest = (n: number) =>
    seq === undefined ? "true" : `(SELECT CAST(value AS INTEGER) FROM state WHERE key = 'reference-seq') = ?${n}`
  const withSeq = (...args: Array<string>) => (seq === undefined ? args : [...args, seq])
  const claim =
    seq === undefined
      ? []
      : [
          db
            .prepare(`INSERT INTO state (key, value) VALUES ('reference-seq', ?1) ON CONFLICT (key) DO UPDATE
            SET value = excluded.value WHERE CAST(excluded.value AS INTEGER) > CAST(state.value AS INTEGER)`)
            .bind(String(seq)),
        ]
  const parts = chunks(prepared)
  const inserts = parts.map(({ json }) =>
    db
      .prepare(
        `INSERT INTO reference (kind, id, doc) SELECT value ->> 'kind', value ->> 'id', value ->> 'doc' FROM json_each(?1) WHERE ${newest(2)} ON CONFLICT (kind, id) DO UPDATE SET doc = excluded.doc WHERE excluded.doc <> reference.doc`,
      )
      .bind(...withSeq(json)),
  )
  const keys = chunks(rows.map(r => [r.kind, r.id]))
  const old = `FROM reference WHERE ${[...keys.map((_, i) => `NOT EXISTS (SELECT 1 FROM json_each(?${i + 1}) j WHERE j.value ->> 0 = reference.kind AND j.value ->> 1 = reference.id)`), newest(keys.length + 1)].join(" AND ")}`
  const oldArgs = withSeq(...keys.map(k => k.json))
  const del = db.prepare(`DELETE ${old}`).bind(...oldArgs)
  // Before the writes, while the rows still differ.
  const bumps = [
    ...parts.map(({ json }) =>
      bump(
        db,
        `${newest(2)} AND EXISTS (SELECT 1 FROM json_each(?1) j LEFT JOIN reference r ON r.kind = j.value ->> 'kind' AND r.id = j.value ->> 'id' WHERE r.doc IS NULL OR r.doc <> j.value ->> 'doc')`,
        ...withSeq(json),
      ),
    ),
    bump(db, `EXISTS (SELECT 1 ${old})`, ...oldArgs),
  ]
  const res = await db.batch([...claim, ...bumps, ...inserts, del])
  return res.slice(claim.length + bumps.length).reduce((n, r) => n + r.meta.changes, 0)
}

export async function notSeenSince(db: D1Database, seq: number) {
  const { results } = await db
    .prepare("SELECT id FROM product WHERE doc IS NOT NULL AND seq < ? LIMIT 1000")
    .bind(seq)
    .all<{ id: string }>()
  return results.map(r => r.id)
}

export async function productsInChannels(db: D1Database, ids: Array<string>) {
  const { results } = await db
    .prepare(
      "SELECT DISTINCT product_id AS id FROM membership WHERE kind = 'channel' AND group_id IN (SELECT value FROM json_each(?))",
    )
    .bind(JSON.stringify(ids))
    .all<{ id: string }>()
  return results.map(r => r.id)
}
export async function productsInCollections(db: D1Database, ids: Array<string>) {
  const { results } = await db
    .prepare("SELECT id FROM product WHERE doc IS NOT NULL AND collection_id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .all<{ id: string }>()
  return results.map(r => r.id)
}

export const writeState = (db: D1Database, key: string, value: Json) =>
  db
    .prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(key, JSON.stringify(value))
    .run()
export async function bumpVersion(db: D1Database): Promise<number> {
  return Number(await bump(db, "true").first("value"))
}
export const readState = async (db: Pick<D1Database, "prepare">, key: string): Promise<Json | undefined> => {
  const v = await db.prepare("SELECT value FROM state WHERE key = ?").bind(key).first<string>("value")
  return v === null ? undefined : parseJson(v)
}

/** Atomically claims the sweep-running lock if idle, stale, or forced. */
export async function claimSweep(
  db: D1Database,
  { id, force, staleMs, now = Date.now() }: { id: string; force: boolean; staleMs: number; now?: number },
): Promise<{ claimed: true } | { claimed: false; running: string }> {
  const next = JSON.stringify({ id, after: "", at: now })
  const [claim, current] = await db.batch<{ value: string }>([
    db
      .prepare(`INSERT INTO state (key, value) VALUES ('sweep-running', ?1) ON CONFLICT (key) DO UPDATE
      SET value = excluded.value
      WHERE ?2 = 1
        OR json_extract(state.value, '$.after') IS NULL
        OR (?3 - CAST(coalesce(json_extract(state.value, '$.at'), 0) AS INTEGER)) >= ?4
      RETURNING value`)
      .bind(next, force ? 1 : 0, now, staleMs),
    db.prepare("SELECT value FROM state WHERE key = 'sweep-running'"),
  ])
  if (claim.results.length) {
    return { claimed: true }
  }
  const raw = current.results[0]?.value
  const parsed = raw ? parseJson(raw) : undefined
  const running =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && typeof parsed.id === "string"
      ? parsed.id
      : ""
  return { claimed: false, running }
}
