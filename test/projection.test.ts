import test from "node:test"
import assert from "node:assert"
import {
  bumpVersion,
  claimSweep,
  STOCK_CAP,
  notSeenSince,
  takeSeq,
  writeProducts,
  writeReference,
  writeStock,
} from "../src/write.ts"
import { runOps } from "../src/ops.ts"
import { catalog, ftsQuery } from "../src/read.ts"
import { stored } from "../src/json.ts"
import type { ListQuery, Filters } from "../src/read.ts"
import { d1, MAX_PARAM_BYTES } from "./d1.ts"
import type { ProductRecord } from "../src/types.ts"

type R = {
  handle?: string
  title?: string
  description?: string
  tracked?: boolean
  collection?: string
  at?: string
  channels?: Array<string>
  categories?: Array<string>
  tags?: Array<string>
  values?: Array<string>
  words?: string
  translations?: ProductRecord["translations"]
  amount?: number
  original?: number
}

const KEY = "pk_1",
  EU = { id: "reg_eu", name: "Europe", currency: "eur", countries: [{ code: "dk", name: "Denmark" }] }
const record = (id: string, o: R = {}): ProductRecord => ({
  doc: {
    id,
    handle: o.handle ?? id,
    title: o.title ?? id,
    subtitle: null,
    description: o.description ?? null,
    images: [],
    options: [],
    variants: [{ id: `${id}_v`, title: "One", sku: null, tracked: o.tracked ?? false, options: {} }],
  },
  thumbnail: null,
  collection_id: o.collection ?? null,
  created_at: o.at ?? "2026-01-01T00:00:00.000Z",
  channels: o.channels ?? ["sc_1"],
  categories: o.categories ?? [],
  tags: o.tags ?? [],
  values: o.values ?? [],
  words: o.words ?? "",
  translations: o.translations ?? {},
  prices: [
    {
      region_id: EU.id,
      currency: "eur",
      amount: o.amount ?? 10,
      original: o.original ?? o.amount ?? 10,
      variants: { [`${id}_v`]: [o.amount ?? 10, o.original ?? o.amount ?? 10] },
    },
  ],
})
async function setup() {
  const db = d1()
  await writeReference(db, [
    { kind: "region", id: EU.id, doc: EU },
    { kind: "key", id: KEY, doc: { channels: ["sc_1"] } },
    { kind: "key", id: "pk_other", doc: { channels: ["sc_2"] } },
    {
      kind: "category",
      id: "top",
      doc: { id: "top", handle: "top", title: "Top", description: null, parent_id: null, rank: 0, path: ["top"] },
    },
    {
      kind: "category",
      id: "sub",
      doc: {
        id: "sub",
        handle: "sub",
        title: "Sub",
        description: null,
        parent_id: "top",
        rank: 0,
        path: ["top", "sub"],
      },
    },
  ])
  const put = (seq: number, ...records: Array<ProductRecord>) =>
    writeProducts(db, { seq, ids: records.map(r => r.doc.id), records })
  const shop = (key = KEY) => catalog(db, { key })
  const titles = async (query: ListQuery = {}, key?: string) =>
    (await shop(key).list(EU, query)).products.map(p => p.title)
  return { db, put, shop, titles }
}

test("seqs always rise, from the database's own counter", async () => {
  const db = d1(),
    s: Array<number> = []
  for (let i = 0; i < 200; i++) {
    s.push(await takeSeq(db))
  }
  assert(s.every((x, i) => !i || x > s[i - 1]) && Number.isSafeInteger(s[199]))
  assert(s[0] >= (Date.now() - 60_000) * 1000, "near the time in microseconds")
})

test("a product is listed, shown and found, with its price and stock", async () => {
  const { db, put, shop, titles } = await setup()
  await put(
    1,
    record("shirt", {
      title: "Café shirt",
      words: "Size S M",
      description: "Soft <b>",
      amount: 8,
      original: 10,
      tracked: true,
    }),
    record("mug", { title: "Mug", at: "2026-02-01T00:00:00.000Z", amount: 5 }),
  )
  assert.deepEqual(await titles(), ["Mug", "Café shirt"])
  assert.deepEqual(
    [await titles({ sort: "price" }), await titles({ sort: "-price" })],
    [
      ["Mug", "Café shirt"],
      ["Café shirt", "Mug"],
    ],
  )
  for (const q of ["cafe", "CAFÉ sh", "soft", "s", '"shirt" OR -(']) {
    assert.deepEqual(await titles({ q }), q.includes("OR") ? [] : ["Café shirt"], q)
  }
  assert.deepEqual([await titles({ q: "  " }), await titles({ q: "nothing" })], [[], []])
  await writeStock(db, {
    seq: 2,
    variantIds: ["shirt_v"],
    rows: [
      { variant_id: "shirt_v", channel_id: "sc_1", available: 500 },
      { variant_id: "shirt_v", channel_id: "sc_2", available: 0 },
    ],
  })
  const p = (await shop().product(EU, "shirt"))!
  assert.deepEqual(
    [p.description, p.variants[0].amount, p.variants[0].original, p.variants[0].available],
    ["Soft <b>", 8, 10, STOCK_CAP],
  )
  assert.equal((await shop().product(EU, "mug"))!.variants[0].available, null)
  assert.equal(ftsQuery('a"b c*'), '"a" "b" "c"')
  assert.equal(ftsQuery('a"b cd*'), '"a" "b" "cd"*')
  assert.equal(ftsQuery("a"), '"a"')
  assert.equal(ftsQuery("ab"), '"ab"*')
})

test("a key sees the products of its own sales channels only", async () => {
  const { put, shop, titles } = await setup()
  await put(1, record("a"), record("b", { channels: ["sc_2"] }))
  assert.deepEqual([await titles(), await titles({}, "pk_other"), await titles({}, "pk_unknown")], [["a"], ["b"], []])
  assert.equal(await shop().product(EU, "b"), undefined)
  assert.deepEqual(await titles({ q: "b" }), [])
})

test("a category shows what the ones below it have; pages follow each other", async () => {
  const { put, titles, shop } = await setup()
  await put(1, record("a", { categories: ["top", "sub"] }), record("b", { categories: ["sub"] }), record("c"))
  assert.deepEqual(
    [await titles({ category: "top" }), await titles({ category: "sub" })],
    [
      ["a", "b"],
      ["a", "b"],
    ],
  )
  const one = await shop().list(EU, { size: 2 }),
    two = await shop().list(EU, { size: 2, page: 2 })
  assert.deepEqual([one.products.length, one.more, two.products.length, two.more], [2, true, 1, false])
})

test("whatever order projections finish in, the one that started last stays", async () => {
  const { put, shop, titles, db } = await setup()
  await put(2, record("a", { title: "new", amount: 2 }))
  await put(1, record("a", { title: "old", amount: 1, categories: ["top"] }))
  const p = (await shop().product(EU, "a"))!
  assert.deepEqual(
    [
      p.title,
      p.variants[0].amount,
      await titles({ category: "top" }),
      await titles({ q: "old" }),
      await titles({ q: "new" }),
    ],
    ["new", 2, [], [], ["new"]],
  )
  // one that found nothing to change counts too
  assert.deepEqual(await put(4, record("a", { title: "new", amount: 2 })), { changed: [], removed: [], unchanged: 1 })
  await put(3, record("a", { title: "old" }))
  assert.deepEqual(await titles(), ["new"])
  await writeStock(db, {
    seq: 6,
    variantIds: ["a_v"],
    rows: [{ variant_id: "a_v", channel_id: "sc_1", available: 1 }],
  })
  await writeStock(db, {
    seq: 5,
    variantIds: ["a_v"],
    rows: [{ variant_id: "a_v", channel_id: "sc_1", available: 9 }],
  })
  assert.equal(await db.prepare("SELECT available FROM stock WHERE channel_id <> ''").first("available"), 1)
})

test("a deleted product leaves, and a late projection doesn't bring it back", async () => {
  const { db, put, titles, shop } = await setup()
  const gone = (seq: number, ...ids: Array<string>) => writeProducts(db, { seq, ids, records: [] })
  await put(1, record("a"))
  assert.deepEqual(await gone(3, "a", "never-seen"), { changed: [], removed: ["a"], unchanged: 0 })
  await put(2, record("a"), record("never-seen"))
  assert.deepEqual([await titles(), await titles({ q: "a" }), await shop().product(EU, "a")], [[], [], undefined])
  for (const t of ["price", "membership", "product_fts"]) {
    assert.equal(await db.prepare(`SELECT count(*) n FROM ${t}`).first("n"), 0, t)
  }
  await put(4, record("a")) // published again
  assert.deepEqual(await titles(), ["a"])
})

test("handles can move between products", async () => {
  const { put, shop } = await setup()
  await put(1, record("a", { handle: "x" }), record("b", { handle: "y" }))
  await put(2, record("a", { handle: "y" }), record("b", { handle: "x" }))
  assert.deepEqual([(await shop().product(EU, "x"))!.id, (await shop().product(EU, "y"))!.id], ["b", "a"])
  await put(3, record("c", { handle: "x" })) // before b's own event
  assert.equal((await shop().product(EU, "x"))!.id, "c")
  await put(1, record("a", { handle: "x" })) // late: takes nothing from anyone
  assert.equal((await shop().product(EU, "x"))!.id, "c")
})

test("a sweep finds what it didn't come across; reference data follows", async () => {
  const { db, put, shop } = await setup()
  await put(1, record("a"), record("b"))
  await put(5, record("a"))
  assert.deepEqual(await notSeenSince(db, 5), ["b"])
  assert.equal(await writeReference(db, [{ kind: "region", id: EU.id, doc: EU }]), 4) // keys and categories are gone
  const ref = await shop().reference()
  assert.deepEqual([(await shop().region("dk"))?.id, ref.channels, ref.known], [EU.id, "[]", false])
})

const key = (channels: Array<string>) => ({ kind: "key" as const, id: KEY, doc: { channels } })
test("an older snapshot of the reference data, arriving late, changes nothing", async () => {
  const { db, shop } = await setup()
  assert.ok((await writeReference(db, [{ kind: "region", id: EU.id, doc: EU }, key(["sc_1", "sc_2"])], 10)) > 0)
  assert.ok((await writeReference(db, [{ kind: "region", id: EU.id, doc: EU }, key(["sc_1"])], 12)) > 0)
  assert.equal(await writeReference(db, [{ kind: "region", id: EU.id, doc: EU }, key(["sc_1", "sc_2"])], 11), 0)
  assert.equal(await writeReference(db, [], 11), 0, "nor does it empty the table")
  assert.equal((await shop().reference()).channels, '["sc_1"]')
  assert.equal(await writeReference(db, [{ kind: "region", id: EU.id, doc: EU }, key(["sc_1"])], 12), 0, "sent again")
})

test("search narrows down by option values, labels, categories, price and sale; each kind counted without its own choice", async () => {
  const { put, shop, titles } = await setup()
  await put(
    1,
    record("a", { title: "A", values: ["Large", "Red"], tags: ["summer"], categories: ["sub"], amount: 10 }),
    record("b", {
      title: "B",
      values: ["Small", "Red"],
      tags: ["winter"],
      categories: ["top"],
      amount: 20,
      original: 30,
    }),
    record("c", { title: "C", values: ["Large", "Blue"], tags: ["summer"], amount: 30 }),
  )
  const of = (filters: Filters) => titles({ filters, sort: "title" })
  assert.deepEqual(await of({ values: ["Large"] }), ["A", "C"])
  assert.deepEqual(await of({ values: ["Large", "Small"] }), ["A", "B", "C"], "within a kind, any")
  assert.deepEqual(await of({ values: ["Large"], tags: ["summer"], min: 15 }), ["C"], "across kinds, all")
  assert.deepEqual(await of({ categories: ["top"] }), ["A", "B"], "a category has what is below it")
  assert.deepEqual([await of({ sale: true }), await of({ max: 20 })], [["B"], ["A", "B"]])
  assert.deepEqual(await titles({ sort: "-title" }), ["C", "B", "A"])
  const f = await shop().facets(EU, { filters: { values: ["Large"] } })
  assert.deepEqual(
    f.values,
    [
      { value: "Large", count: 2 },
      { value: "Red", count: 2 },
      { value: "Blue", count: 1 },
      { value: "Small", count: 1 },
    ],
    "values counted as if none were chosen",
  )
  assert.deepEqual(f.tags, [{ value: "summer", count: 2 }], "labels counted among the Large ones")
  assert.deepEqual(f.price, { min: 10, max: 30 })
})

test("a product, a category and a collection in another language; search finds it in either", async () => {
  const { db, put } = await setup()
  await writeReference(db, [
    { kind: "region", id: EU.id, doc: EU },
    { kind: "key", id: KEY, doc: { channels: ["sc_1"] } },
    { kind: "locale", id: "fr-FR", doc: { code: "fr-FR", name: "French" } },
    {
      kind: "category",
      id: "top",
      doc: {
        id: "top",
        handle: "top",
        title: "Top",
        description: null,
        parent_id: null,
        rank: 0,
        path: ["top"],
        translations: { "fr-FR": { title: "Haut", description: null } },
      },
    },
  ])
  const fr = { ...record("shirt").doc, title: "Chemise" }
  await put(1, record("shirt", { title: "Shirt", words: "Chemise", translations: { "fr-FR": fr } }))
  const [en, french, unknown] = ["", "fr-FR", "xx-XX"].map(locale =>
    catalog(db, { key: KEY, locale: locale || undefined }),
  )
  assert.deepEqual(
    [
      (await en.product(EU, "shirt"))!.title,
      (await french.product(EU, "shirt"))!.title,
      (await unknown.product(EU, "shirt"))!.title,
    ],
    ["Shirt", "Chemise", "Shirt"],
  )
  assert.deepEqual(
    [(await en.list(EU, {})).products[0].title, (await french.list(EU, {})).products[0].title],
    ["Shirt", "Chemise"],
  )
  assert.deepEqual(
    [(await en.reference()).categories[0].title, (await french.reference()).categories[0].title],
    ["Top", "Haut"],
  )
  assert.deepEqual(
    (await en.list(EU, { q: "chemi" })).products.map(p => p.id),
    ["shirt"],
  )
  await put(2, record("shirt", { title: "Shirt" }))
  assert.equal((await french.product(EU, "shirt"))!.title, "Shirt", "a translation that is gone is gone")
})

test("a new cart goes in a sales channel of the key that sells the variant", async () => {
  const { db, put } = await setup()
  await writeReference(db, [
    { kind: "region", id: EU.id, doc: EU },
    { kind: "key", id: KEY, doc: { channels: ["sc_1", "sc_2"] } },
  ])
  await put(1, record("a", { channels: ["sc_2", "sc_3"] }), record("b", { channels: ["sc_3"] }))
  const shop = catalog(db, { key: KEY })
  assert.deepEqual(
    [await shop.channelFor("a_v"), await shop.channelFor("b_v"), await shop.channelFor("none")],
    ["sc_2", undefined, undefined],
  )
})

test("stale handle reuse cannot displace a newer product, and legitimate handle steal clears all dependent rows", async () => {
  const { db, put, shop, titles } = await setup()
  const fr = { ...record("old", { handle: "x" }).doc, title: "Ancien" }
  await put(
    2,
    record("old", {
      handle: "x",
      title: "Old",
      categories: ["top"],
      tags: ["t1"],
      values: ["Red"],
      translations: { "fr-FR": fr },
    }),
  )
  // Legitimate handle steal at seq=3 clears all dependent rows of 'old'
  await put(3, record("new", { handle: "x", title: "New" }))
  assert.equal((await shop().product(EU, "x"))!.id, "new")
  for (const t of ["price", "membership", "product_fts", "product_translation", "variant"]) {
    assert.equal(
      await db.prepare(`SELECT count(*) n FROM ${t} WHERE product_id = 'old'`).first("n"),
      0,
      `${t} should be cleared for displaced product`,
    )
  }
  assert.deepEqual(await titles({ q: "Old" }), [])
  // Late write at seq=1 for brand-new product 'late' reusing handle 'x' must NOT displace 'new' (seq=3)
  const lateRes = await put(1, record("late", { handle: "x", title: "Late" }))
  assert.deepEqual(lateRes, { changed: [], removed: [], unchanged: 0 })
  assert.equal((await shop().product(EU, "x"))!.id, "new")
  assert.equal(await db.prepare("SELECT count(*) n FROM product WHERE id = 'late'").first("n"), 0)
})

test("stale writes and stale deletes are excluded from changed/removed counts", async () => {
  const { db, put, titles } = await setup()
  await put(5, record("a", { title: "v5" }))
  assert.deepEqual(await put(3, record("a", { title: "v3" })), { changed: [], removed: [], unchanged: 0 })
  assert.deepEqual(await writeProducts(db, { seq: 4, ids: ["a"], records: [] }), {
    changed: [],
    removed: [],
    unchanged: 0,
  })
  assert.deepEqual(await titles(), ["v5"])
})

test("channelFor prefers a sales channel with available stock via the variant index", async () => {
  const { db, put } = await setup()
  await writeReference(db, [
    { kind: "region", id: EU.id, doc: EU },
    { kind: "key", id: KEY, doc: { channels: ["sc_1", "sc_2"] } },
  ])
  await put(1, record("a", { channels: ["sc_1", "sc_2"], tracked: true }))
  await writeStock(db, {
    seq: 2,
    variantIds: ["a_v"],
    rows: [
      { variant_id: "a_v", channel_id: "sc_1", available: 0 },
      { variant_id: "a_v", channel_id: "sc_2", available: 5 },
    ],
  })
  const shop = catalog(db, { key: KEY })
  assert.equal(await shop.channelFor("a_v"), "sc_2")
  // Untracked variant deleted when rows is empty
  await writeStock(db, { seq: 3, variantIds: ["a_v"], rows: [] })
  assert.equal(
    await db.prepare("SELECT count(*) n FROM stock WHERE variant_id = 'a_v' AND channel_id <> ''").first("n"),
    0,
  )
  // An older write that arrives late can't bring rows back, though the newer one left none
  await writeStock(db, {
    seq: 2,
    variantIds: ["a_v"],
    rows: [{ variant_id: "a_v", channel_id: "sc_2", available: 9 }],
  })
  assert.equal(
    await db.prepare("SELECT count(*) n FROM stock WHERE variant_id = 'a_v' AND channel_id <> ''").first("n"),
    0,
  )
  assert.equal((await shop.product(EU, "a"))?.variants[0].available, 0)
})

test("unknown category filter returns 0 products instead of all products", async () => {
  const { put, titles } = await setup()
  await put(1, record("a", { categories: ["top"] }), record("b"))
  assert.deepEqual(await titles({ filters: { categories: ["does-not-exist"] } }), [])
})

test("direct medusa-edge/read clamps size/page, falls back on invalid sort, and caps filter arrays", async () => {
  const { put, shop } = await setup()
  await put(1, record("a", { title: "A" }), record("b", { title: "B" }))
  // Negative size must not become SQLite LIMIT -1 (unbounded)
  const neg = await shop().list(EU, { size: -2, page: -5 })
  assert.equal(neg.products.length, 1)
  // Invalid runtime sort must not throw SQLite syntax error
  const badSort = await shop().list(EU, stored<ListQuery>('{"sort":"not-a-sort"}'))
  assert.equal(badSort.products.length, 2)
})

test("collection and category filters match handles as well as ids; region is case-insensitive; prices() returns variant prices", async () => {
  const { db, put, shop, titles } = await setup()
  await writeReference(db, [
    { kind: "region", id: EU.id, doc: EU },
    { kind: "key", id: KEY, doc: { channels: ["sc_1"] } },
    { kind: "collection", id: "pcol_1", doc: { id: "pcol_1", handle: "summer", title: "Summer" } },
    {
      kind: "category",
      id: "pcat_1",
      doc: {
        id: "pcat_1",
        handle: "apparel",
        title: "Apparel",
        description: null,
        parent_id: null,
        rank: 0,
        path: ["pcat_1"],
      },
    },
    {
      kind: "category",
      id: "pcat_2",
      doc: {
        id: "pcat_2",
        handle: "shirts",
        title: "Shirts",
        description: null,
        parent_id: "pcat_1",
        rank: 0,
        path: ["pcat_1", "pcat_2"],
      },
    },
  ])
  await put(
    1,
    record("a", { collection: "pcol_1", categories: ["pcat_2"], amount: 15, original: 20 }),
    record("b", { categories: ["pcat_1"], amount: 25 }),
  )
  assert.deepEqual(await titles({ collection: "summer" }), ["a"])
  assert.deepEqual(await titles({ collection: "pcol_1" }), ["a"])
  assert.deepEqual(await titles({ collection: "missing" }), [])
  assert.deepEqual(await titles({ category: "apparel", sort: "title" }), ["a", "b"])
  assert.deepEqual(await titles({ category: "shirts" }), ["a"])
  assert.deepEqual(await titles({ category: "missing" }), [])
  assert.deepEqual(await titles({ filters: { categories: ["shirts"] } }), ["a"])
  assert.equal((await shop().region("DK"))?.id, EU.id)
  const prices = await shop().prices(EU, ["a", "b"])
  assert.deepEqual(prices.get("a"), { a_v: [15, 20] })
  assert.deepEqual(prices.get("b"), { b_v: [25, 25] })
  assert.equal((await shop("pk_other").prices(EU, ["a", "b"])).size, 0, "only for products in the key's channels")
})

test("deleted products and removed variants clean up stock; stale stock writes cannot resurrect removed channels", async () => {
  const { db, put } = await setup()
  await put(1, record("a", { tracked: true }))
  await writeStock(db, {
    seq: 2,
    variantIds: ["a_v"],
    rows: [
      { variant_id: "a_v", channel_id: "sc_1", available: 5 },
      { variant_id: "a_v", channel_id: "sc_2", available: 3 },
    ],
  })
  // Newer stock write removes sc_2
  await writeStock(db, {
    seq: 4,
    variantIds: ["a_v"],
    rows: [{ variant_id: "a_v", channel_id: "sc_1", available: 4 }],
  })
  // Stale stock write at seq=3 must NOT resurrect sc_2
  await writeStock(db, {
    seq: 3,
    variantIds: ["a_v"],
    rows: [
      { variant_id: "a_v", channel_id: "sc_1", available: 9 },
      { variant_id: "a_v", channel_id: "sc_2", available: 9 },
    ],
  })
  const rows = await db
    .prepare(
      "SELECT channel_id, available FROM stock WHERE variant_id = 'a_v' AND channel_id <> '' ORDER BY channel_id",
    )
    .all()
  assert.deepEqual(rows.results, [{ channel_id: "sc_1", available: 4 }])
  // Deleting product cleans up its variant stock rows
  await writeProducts(db, { seq: 5, ids: ["a"], records: [] })
  assert.equal(await db.prepare("SELECT count(*) n FROM stock WHERE variant_id = 'a_v'").first("n"), 0)
})

test("bumpVersion monotonically increases even within the same millisecond", async () => {
  const db = d1()
  const a = await bumpVersion(db)
  const b = await bumpVersion(db)
  const c = await bumpVersion(db)
  assert.ok(b > a && c > b)
})

const version = async (db: D1Database) =>
  Number(await db.prepare("SELECT value FROM state WHERE key = 'version'").first("value"))
test("a change whose version can't be moved isn't made, so sending it again makes both", async () => {
  const { db, shop } = await setup()
  const v = await version(db)
  const revoke = () => runOps(db, [{ op: "reference", seq: 10, rows: [{ kind: "region", id: EU.id, doc: EU }] }])
  await db
    .prepare(
      "CREATE TRIGGER down BEFORE UPDATE ON state WHEN NEW.key = 'version' BEGIN SELECT RAISE(ABORT, 'D1 is down'); END",
    )
    .run()
  await assert.rejects(revoke, /D1 is down/)
  assert.deepEqual([(await shop().reference()).known, await version(db)], [true, v])
  await db.prepare("DROP TRIGGER down").run()
  assert.equal((await revoke()).changes, true)
  assert.equal((await shop().reference()).known, false)
  assert.ok((await version(db)) > v)
})

test("a removal moves the version even if a later write of the same op is refused", async () => {
  const { db, put, titles } = await setup()
  await put(1, record("a"), record("b"))
  const v = await version(db)
  const records = [record("x", { handle: "same" }), record("y", { handle: "same" })]
  await assert.rejects(writeProducts(db, { seq: 2, ids: ["a", "x", "y"], records }), /UNIQUE/)
  assert.deepEqual(await titles(), ["b"])
  assert.ok((await version(db)) > v)
})

type Written = Awaited<ReturnType<typeof writeProducts | typeof writeStock | typeof writeReference>>
test("the version moves with every kind of change, and stays when a write changes nothing", async () => {
  const { db, put } = await setup()
  const moves = async (write: () => Promise<Written>) => {
    const v = await version(db)
    await write()
    return (await version(db)) > v
  }
  const reference = (seq: number, ...channels: Array<string>) =>
    writeReference(db, [{ kind: "region", id: EU.id, doc: EU }, key(channels)], seq)
  const stock = (seq: number, variantIds: Array<string>, ...available: Array<number>) =>
    writeStock(db, {
      seq,
      variantIds,
      rows: available.map((n, i) => ({ variant_id: "a_v", channel_id: `sc_${i + 1}`, available: n })),
    })
  const gone = (seq: number) => writeProducts(db, { seq, ids: ["a"], records: [] })
  const steps: Array<[string, boolean, () => Promise<Written>]> = [
    ["reference rows removed", true, () => reference(1, "sc_1")],
    ["the same reference", false, () => reference(2, "sc_1")],
    ["a reference row changed", true, () => reference(4, "sc_2")],
    ["an older reference", false, () => reference(3, "sc_1")],
    ["a new product", true, () => put(5, record("a"))],
    ["the same product", false, () => put(6, record("a"))],
    ["a changed product", true, () => put(7, record("a", { title: "A" }))],
    ["an older product", false, () => put(6, record("a"))],
    ["new stock", true, () => stock(8, ["a_v"], 5, 5)],
    ["the same stock", false, () => stock(9, ["a_v"], 5, 5)],
    ["other stock", true, () => stock(10, ["a_v"], 4, 5)],
    ["stock gone from a channel", true, () => stock(11, ["a_v"], 4)],
    ["stock of a variant not named", true, () => stock(12, [], 3)],
    ["older stock", false, () => stock(9, ["a_v"], 9)],
    ["an older removal", false, () => gone(6)],
    ["a removal", true, () => gone(13)],
    ["the same removal", false, () => gone(14)],
  ]
  for (const [what, expected, write] of steps) {
    assert.equal(await moves(write), expected, what)
  }
})

test("writeStock reports changes only when available stock actually changes", async () => {
  const { db } = await setup()
  assert.equal(
    await writeStock(db, {
      seq: 2,
      variantIds: ["v1"],
      rows: [{ variant_id: "v1", channel_id: "sc_1", available: 5 }],
    }),
    true,
  )
  assert.equal(
    await writeStock(db, {
      seq: 3,
      variantIds: ["v1"],
      rows: [{ variant_id: "v1", channel_id: "sc_1", available: 5 }],
    }),
    false,
    "identical stock at a newer seq does not bump version",
  )
  assert.equal(
    await writeStock(db, {
      seq: 1,
      variantIds: ["v1"],
      rows: [{ variant_id: "v1", channel_id: "sc_1", available: 9 }],
    }),
    false,
    "stale stock write does not bump version",
  )
  assert.equal(
    await writeStock(db, {
      seq: 4,
      variantIds: ["v1"],
      rows: [{ variant_id: "v1", channel_id: "sc_1", available: 3 }],
    }),
    true,
  )
  assert.equal(await writeStock(db, { seq: 5, variantIds: ["v1"], rows: [] }), true, "deleting a channel changes stock")
  assert.equal(
    await writeStock(db, { seq: 6, variantIds: ["v1"], rows: [] }),
    false,
    "re-clearing already-empty variant does not bump version",
  )
})

test("claimSweep atomically acquires the lock when idle, stale, or forced", async () => {
  const db = d1()
  const t0 = 1_000_000
  assert.deepEqual(await claimSweep(db, { id: "s1", force: false, staleMs: 60_000, now: t0 }), { claimed: true })
  assert.deepEqual(await claimSweep(db, { id: "s2", force: false, staleMs: 60_000, now: t0 + 10_000 }), {
    claimed: false,
    running: "s1",
  })
  assert.deepEqual(await claimSweep(db, { id: "s3", force: false, staleMs: 60_000, now: t0 + 60_000 }), {
    claimed: true,
  })
  assert.deepEqual(await claimSweep(db, { id: "s4", force: true, staleMs: 60_000, now: t0 + 61_000 }), {
    claimed: true,
  })
})

test("writes larger than D1 takes in one parameter are split; one that isn't is refused", async () => {
  const db = d1()
  const tooBig = "é".repeat(MAX_PARAM_BYTES / 2 + 1)
  await assert.rejects(async () => db.prepare("SELECT ?1 AS v").bind(tooBig).all(), /too big/)
  await assert.rejects(db.batch([db.prepare("SELECT ?1 AS v").bind(tooBig)]), /too big/)

  const text = "é".repeat(25_000) // 50 KB
  const ids = Array.from({ length: 60 }, (_, i) => `p${i}`)
  const products = await writeProducts(db, {
    seq: await takeSeq(db),
    ids,
    records: ids.map(id => record(id, { description: text })),
  })
  assert.deepEqual(products.changed.sort(), [...ids].sort())

  const reference = ids.map(id => ({
    kind: "category" as const,
    id,
    doc: { id, handle: id, title: id, description: text, parent_id: null, rank: 0, path: [id] },
  }))
  assert.equal(await writeReference(db, reference, await takeSeq(db)), ids.length)

  const variantIds = Array.from({ length: 30_000 }, (_, i) => `variant_${String(i).padStart(32, "0")}`)
  const rows = variantIds.map(variant_id => ({ variant_id, channel_id: "sc_1", available: 1 }))
  assert.equal(await writeStock(db, { seq: await takeSeq(db), variantIds, rows }), true)
  const n = await db.prepare("SELECT count(*) AS n FROM stock WHERE channel_id = 'sc_1'").first("n")
  assert.equal(n, variantIds.length)
})
