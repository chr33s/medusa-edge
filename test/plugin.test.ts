import test from "node:test"
import assert from "node:assert"
import { fakeMedusa, worker, container, SECRET } from "./fixtures.ts"
import type { ListBody } from "./fixtures.ts"

import {
  EVENTS,
  getRoute,
  onEvent,
  optionsOf,
  postRoute,
  priceListJob,
  referenceJob,
  reset,
} from "../src/plugin/index.ts"
import { remoteSink, localSink } from "../src/plugin/sink.ts"
import { createReplicator } from "../src/plugin/replicate.ts"
import { workFor } from "../src/plugin/events.ts"
import { readProducts, readReference } from "../src/plugin/source.ts"

test("events close together are read together, each product once, and land in the Worker's copy", async () => {
  const m = fakeMedusa(),
    w = worker()
  for (const id of ["a", "b", "c"]) {
    m.store.products.set(id, m.product(id))
  }
  const r = createReplicator({
    sink: remoteSink({ url: "https://catalog.example", secret: SECRET, fetch: w.fetch }),
    query: m.query,
    debounceMs: 20,
  })
  await r.projectReference()
  await Promise.all([
    r.schedule({ products: ["a", "b"] }),
    r.schedule({ products: ["b", "c"] }),
    r.schedule({ products: ["a"] }),
  ])
  assert.deepEqual(m.store.reads, [["a", "b", "c"]], "one read for all three")
  const list = await (await w.read("/catalog/products?country=dk&sort=title")).json<ListBody>()
  assert.deepEqual(
    list.products.map(p => p.id),
    ["a", "b", "c"],
  )
  // unpublished: it leaves the copy
  const b = m.store.products.get("b")
  assert.ok(b)
  b.status = "draft"
  await r.schedule({ products: ["b"] })
  assert.deepEqual(
    (await (await w.read("/catalog/products?country=dk&sort=title")).json<ListBody>()).products.map(p => p.id),
    ["a", "c"],
  )
})

test("a sweep fills an empty copy, removes what Medusa no longer has, and leaves a running one alone", async () => {
  const m = fakeMedusa(),
    w = worker()
  for (const id of ["p1", "p2", "p3"]) {
    m.store.products.set(id, m.product(id))
  }
  const sink = remoteSink({ url: "https://catalog.example", secret: SECRET, fetch: w.fetch })
  const r = createReplicator({ sink, query: m.query })
  const first = await r.sweep()
  assert.ok(!("skipped" in first))
  assert.deepEqual([first.products, first.drifted], [3, 3])
  m.store.products.delete("p2")
  const p3 = m.store.products.get("p3")
  assert.ok(p3)
  p3.title = "renamed"
  const second = await r.sweep()
  assert.ok(!("skipped" in second))
  assert.deepEqual([second.products, second.drifted, [...second.examples].sort()], [2, 2, ["p2", "p3"]])
  assert.deepEqual(
    (await (await w.read("/catalog/products?country=dk&sort=title")).json<ListBody>()).products.map(p => p.title),
    ["p1", "renamed"],
  )
  assert.deepEqual(await r.lastSweep(), second)
  await sink.writeState("sweep-running", { id: "elsewhere", after: "p1", at: Date.now() })
  assert.deepEqual(await r.sweep(), { skipped: true, running: "elsewhere" })
  assert.ok(!("skipped" in (await r.sweep({ force: true }))))
})

test("the remote sink retries what may pass, not a refusal, and wants https", async () => {
  let calls = 0
  const flaky = async () => (++calls < 3 ? new Response("busy", { status: 503 }) : Response.json({ results: [7] }))
  assert.equal(await remoteSink({ url: "https://c.example", secret: SECRET, fetch: flaky, backoffMs: 1 }).seq(), 7)
  assert.equal(calls, 3)
  calls = 0
  const refused = async () => {
    calls++
    return new Response("bad signature", { status: 401 })
  }
  await assert.rejects(
    remoteSink({ url: "https://c.example", secret: SECRET, fetch: refused, backoffMs: 1 }).seq(),
    /answered 401: bad signature/,
  )
  assert.equal(calls, 1)
  assert.throws(() => remoteSink({ url: "http://c.example", secret: SECRET }), /must be https/)
  assert.throws(
    () => remoteSink({ url: "https://c.example", secret: SECRET, ingest: "//evil.example/ingest" }),
    /relative path/,
  )
  assert.throws(
    () => remoteSink({ url: "https://c.example", secret: SECRET, ingest: "https://evil.example/ingest" }),
    /relative path/,
  )
  assert.doesNotThrow(() => remoteSink({ url: "http://localhost:8787", secret: SECRET }))
})

test("with the D1 binding instead (Medusa in a Worker), the same writes go straight to D1", async () => {
  const m = fakeMedusa(),
    w = worker()
  m.store.products.set("a", m.product("a"))
  const r = createReplicator({ sink: localSink(w.db), query: m.query, debounceMs: 1 })
  await r.projectReference()
  await r.schedule({ products: ["a"] })
  assert.deepEqual(
    (await (await w.read("/catalog/products?country=dk")).json<ListBody>()).products.map(p => p.id),
    ["a"],
  )
})

test("the subscriber: options from medusa-config or the environment; off, it does nothing", async () => {
  reset()
  const m = fakeMedusa(),
    w = worker()
  m.store.products.set("a", m.product("a"))
  const off = container(m.query, {})
  const env = { url: process.env.MEDUSA_EDGE_URL, secret: process.env.MEDUSA_EDGE_SECRET }
  delete process.env.MEDUSA_EDGE_URL
  delete process.env.MEDUSA_EDGE_SECRET
  try {
    await onEvent({ event: { name: "product.updated", data: { id: "a" } }, container: off })
    assert.equal(m.store.reads.length, 0)
    const res = {
      code: 0,
      body: null as unknown,
      status(c: number) {
        this.code = c
        return this
      },
      json(b: unknown) {
        this.body = b
      },
    }
    await getRoute({ scope: off }, res)
    assert.deepEqual(res.body, { enabled: false, last_sweep: null })
    // on through the db option: the D1 binding of a Worker
    const on = container(m.query, { db: () => w.db, debounceMs: 1 })
    await onEvent({ event: { name: "product.created", data: { id: "a" } }, container: on })
    await onEvent({ event: { name: "product-variant.updated", data: [{ id: "a_v" }] }, container: on })
    assert.deepEqual(m.store.reads, [["a"], ["a"]])
    await postRoute({ scope: on, query: { wait: "true" } }, res)
    assert.partialDeepStrictEqual(res.body, { products: 1 })
    assert.ok(EVENTS.includes("product.updated") && EVENTS.includes("inventory.inventory-level.updated"))
    assert.equal(optionsOf(container(m.query, { url: "https://x.example" })).url, "https://x.example")
  } finally {
    if (env.url) {
      process.env.MEDUSA_EDGE_URL = env.url
    }
    if (env.secret) {
      process.env.MEDUSA_EDGE_SECRET = env.secret
    }
    reset()
  }
})

test("workFor resolves price_set_ids without id, inventory, translations, types, channels, collections, categories", async () => {
  const m = fakeMedusa(),
    w = worker()
  const sink = localSink(() => w.db)
  const query = {
    async graph(q: any): Promise<{ data: Array<unknown> }> {
      if (q.entity === "price_set") {
        return { data: [{ variant: { product_id: "p1" } }] }
      }
      if (q.entity === "inventory_level" || q.entity === "reservation") {
        return { data: [{ inventory_item_id: "ii_1" }] }
      }
      if (q.entity === "product_variant_inventory_items") {
        return { data: [{ variant_id: "v1" }] }
      }
      if (q.entity === "translation") {
        return {
          data: [
            { reference: "product", reference_id: "p1" },
            { reference: "product_category", reference_id: "cat_1" },
          ],
        }
      }
      if (q.entity === "product_category") {
        return { data: [{ products: [{ id: "p2" }] }] }
      }
      return m.query.graph(q)
    },
  }
  assert.deepEqual(
    await workFor({ name: "price-list.prices_updated", data: { price_set_ids: ["ps_1"] } }, query, sink),
    { products: ["p1"] },
  )
  assert.deepEqual(await workFor({ name: "inventory.inventory-level.updated", data: { id: "il_1" } }, query, sink), {
    stock: ["v1"],
  })
  for (const name of ["inventory-level.updated", "reservation-item.created", "inventory.reservation-item.deleted"]) {
    assert.ok(EVENTS.includes(name), name)
    assert.deepEqual(await workFor({ name, data: { id: "x_1" } }, query, sink), { stock: ["v1"] }, name)
  }
  assert.deepEqual(
    await workFor(
      { name: "LinkProductSalesChannel.attached", data: [{ id: "l_1", product_id: "p9", sales_channel_id: "sc_1" }] },
      query,
      sink,
    ),
    { products: ["p9"] },
  )
  assert.deepEqual(await workFor({ name: "translation.updated", data: { id: "tr_1" } }, query, sink), {
    reference: true,
    products: ["p1"],
  })
  assert.deepEqual(await workFor({ name: "product-type.deleted", data: { id: "pt_1" } }, query, sink), { sweep: true })
  assert.deepEqual(await workFor({ name: "product-category.updated", data: { id: "cat_1" } }, query, sink), {
    reference: true,
    products: ["p2"],
  })
})

test("priceListJob emits price-list.updated for active price lists crossing the window", async () => {
  reset()
  const w = worker()
  const emitted: Array<{ name: string; data: object }> = []
  const query = {
    async graph(q: any): Promise<{ data: Array<unknown> }> {
      if (q.entity === "price_list") {
        return { data: [{ id: "pl_1" }, { id: "pl_2" }] }
      }
      return { data: [] }
    },
  }
  const c = {
    resolve(name: string): any {
      if (name === "query") {
        return query
      }
      if (name === "configModule") {
        return { plugins: [{ resolve: "medusa-edge", options: { db: () => w.db } }] }
      }
      if (name === "logger") {
        return { info() {}, warn() {}, error() {} }
      }
      if (name === "event_bus") {
        return {
          emit: async (events: Array<{ name: string; data: object }>) => {
            emitted.push(...events)
          },
        }
      }
      throw new Error(`no ${name}`)
    },
  }
  try {
    await priceListJob(c, { scheduledFor: new Date("2026-06-01T12:00:00.000Z") })
    assert.deepEqual(emitted, [
      { name: "price-list.updated", data: { id: "pl_1" } },
      { name: "price-list.updated", data: { id: "pl_2" } },
    ])
  } finally {
    reset()
  }
})

test("source indexes variant titles and category names in words, and defaults empty category mpath", async () => {
  const m = fakeMedusa()
  const p = m.product("p1")
  p.variants[0].title = "Midnight XL"
  p.categories = [{ id: "cat_1", name: "Outerwear" }]
  m.store.products.set("p1", p)
  m.store.categories = [
    {
      id: "cat_1",
      handle: "outerwear",
      name: "Outerwear",
      description: null,
      parent_category_id: null,
      rank: 0,
      mpath: "",
    },
  ]
  const [rec] = await readProducts(m.query, ["p1"])
  assert.match(rec.words, /Midnight XL/)
  assert.match(rec.words, /Outerwear/)
  const refs = await readReference(m.query)
  const cat = refs.find(r => r.kind === "category")
  assert.ok(cat && cat.kind === "category")
  assert.deepEqual(cat.doc.path, ["cat_1"])
})

const category = (id: string, mpath: string) => ({
  id,
  handle: id,
  name: id,
  description: null,
  parent_category_id: null,
  rank: 0,
  mpath,
})
test("a category that is internal or inactive, or below one, is not in a product's categories or words", async () => {
  const m = fakeMedusa()
  const p = m.product("p1")
  p.categories = [
    { id: "cat_open", name: "Outerwear", mpath: "cat_open" },
    { id: "cat_b2b", name: "Wholesale", mpath: "cat_b2b" },
    { id: "cat_below", name: "Pallets", mpath: "cat_b2b.cat_below" },
  ]
  m.store.products.set("p1", p)
  m.store.categories = [
    category("cat_open", "cat_open"),
    category("cat_b2b", "cat_b2b"),
    category("cat_below", "cat_b2b.cat_below"),
  ]
  m.store.hidden.add("cat_b2b")
  const [rec] = await readProducts(m.query, ["p1"])
  assert.deepEqual(rec.categories, ["cat_open"])
  assert.match(rec.words, /Outerwear/)
  assert.doesNotMatch(rec.words, /Wholesale|Pallets/)
})

test("locales that can't be read fail the batch; only a store without them has none", async () => {
  const m = fakeMedusa()
  m.store.products.set("p1", m.product("p1"))
  const failing = (message: string) => ({
    async graph(q: any): Promise<{ data: Array<unknown> }> {
      if (q.entity === "store") {
        throw new Error(message)
      }
      return m.query.graph(q)
    },
  })
  await assert.rejects(readProducts(failing("connection timed out"), ["p1"]), /timed out/)
  await assert.rejects(readReference(failing("connection timed out")), /timed out/)
  const old = failing("Entity 'Store' does not have property 'supported_locales'")
  assert.equal((await readProducts(old, ["p1"])).length, 1)
  assert.ok(!(await readReference(old)).some(r => r.kind === "locale"))
})

test("the plugin posts to the ingest path it is given; the reference job sends reference data", async () => {
  reset()
  const m = fakeMedusa(),
    w = worker({ ingest: "/internal/ingest" }),
    db = w.db
  const paths: Array<string> = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    paths.push(new URL(new Request(input, init).url).pathname)
    return w.fetch(input, init)
  }
  try {
    const c = container(m.query, {
      url: "https://catalog.example",
      secret: SECRET,
      ingest: "/internal/ingest",
      debounceMs: 1,
    })
    assert.equal(optionsOf(c).ingest, "/internal/ingest")
    await referenceJob(c)
    assert.ok(paths.length > 0 && paths.every(p => p === "/internal/ingest"), paths.join())
    assert.equal(await db.prepare("SELECT count(*) n FROM reference WHERE kind = 'key'").first("n"), 1)
    // a key revoked in Medusa is gone at the next run
    m.store.keys = []
    await referenceJob(c)
    assert.equal(await db.prepare("SELECT count(*) n FROM reference WHERE kind = 'key'").first("n"), 0)
  } finally {
    globalThis.fetch = real
    reset()
  }
})

test("sweep clears sweep-running lock when an error occurs mid-sweep", async () => {
  const w = worker()
  const sink = localSink(() => w.db)
  const failingQuery = {
    async graph(q: any): Promise<{ data: Array<unknown> }> {
      if (q.entity === "product") {
        throw new Error("db boom")
      }
      return { data: [] }
    },
  }
  const r = createReplicator({ sink, query: failingQuery })
  await assert.rejects(r.sweep(), /db boom/)
  const state = await sink.readState("sweep-running")
  assert.equal(state?.after, null)
})

test("store.updated, restored events, trailing-slash plugin path, and unconfigured postRoute MedusaError", async () => {
  reset()
  const m = fakeMedusa(),
    w = worker()
  const sink = localSink(() => w.db)
  assert.ok(EVENTS.includes("store.updated"))
  assert.ok(EVENTS.includes("product.restored"))
  assert.deepEqual(await workFor({ name: "store.updated", data: { id: "st_1" } }, m.query, sink), { reference: true })
  assert.deepEqual(await workFor({ name: "product.restored", data: { id: "p_1" } }, m.query, sink), {
    products: ["p_1"],
  })
  const trailing = {
    resolve(name: string): any {
      if (name === "configModule") {
        return { plugins: [{ resolve: "./plugins/medusa-edge/", options: { url: "https://t.example" } }] }
      }
      throw new Error(`no ${name}`)
    },
  }
  assert.equal(optionsOf(trailing).url, "https://t.example")
  const env = { url: process.env.MEDUSA_EDGE_URL, secret: process.env.MEDUSA_EDGE_SECRET }
  delete process.env.MEDUSA_EDGE_URL
  delete process.env.MEDUSA_EDGE_SECRET
  try {
    const off = container(m.query, {})
    const res = {
      status() {
        return this
      },
      json() {},
    }
    await assert.rejects(postRoute({ scope: off }, res), (err: any) => err?.type === "not_allowed")
  } finally {
    if (env.url) {
      process.env.MEDUSA_EDGE_URL = env.url
    }
    if (env.secret) {
      process.env.MEDUSA_EDGE_SECRET = env.secret
    }
    reset()
  }
})
