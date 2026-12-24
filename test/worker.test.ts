import test from "node:test"
import assert from "node:assert"
import { sign } from "../src/sign.ts"
import { setTimeout as sleep } from "node:timers/promises"
import { worker, SECRET, KEY } from "./fixtures.ts"
import type { ListBody } from "./fixtures.ts"

const EU = { id: "reg_eu", name: "Europe", currency: "eur", countries: [{ code: "dk", name: "Denmark" }] }
const record = (id: string, o: { title?: string } = {}) => ({
  doc: {
    id,
    handle: id,
    title: o.title ?? id,
    subtitle: null,
    description: null,
    images: [],
    options: [],
    variants: [{ id: `${id}_v`, title: "One", sku: null, tracked: false, options: {} }],
  },
  translations: {},
  thumbnail: null,
  collection_id: null,
  created_at: "2026-01-01T00:00:00.000Z",
  channels: ["sc_1"],
  categories: [],
  tags: [],
  values: [],
  words: "",
  prices: [{ region_id: EU.id, currency: "eur", amount: 10, original: 10, variants: { [`${id}_v`]: [10, 10] } }],
})
async function ingest(w: ReturnType<typeof worker>, ops: Array<object>, secret = SECRET) {
  const body = JSON.stringify({ ops })
  return w.fetch("https://catalog.example/__medusa-edge/ingest", {
    method: "POST",
    headers: { "content-type": "application/json", ...(await sign(secret, body)) },
    body,
  })
}
async function seed(w: ReturnType<typeof worker>, ...ids: Array<string>) {
  await ingest(w, [
    {
      op: "reference",
      rows: [
        { kind: "region", id: EU.id, doc: EU },
        { kind: "key", id: KEY, doc: { channels: ["sc_1"] } },
      ],
    },
  ])
  const [seq] = (await (await ingest(w, [{ op: "seq" }])).json<any>()).results
  return ingest(w, [{ op: "products", seq, ids, records: ids.map(id => record(id)) }])
}

test("ingest takes signed ops only, in order, and answers with their results", async () => {
  const w = worker()
  const unsigned = await w.fetch("https://catalog.example/__medusa-edge/ingest", {
    method: "POST",
    body: JSON.stringify({ ops: [{ op: "seq" }] }),
  })
  assert.equal(unsigned.status, 401)
  assert.equal((await ingest(w, [{ op: "seq" }], "y".repeat(40))).status, 401, "another secret")
  assert.equal((await w.fetch("https://catalog.example/__medusa-edge/ingest")).status, 405)
  const r = await ingest(w, [{ op: "seq" }, { op: "seq" }])
  const [a, b] = (await r.json<any>()).results
  assert.ok(b > a)
  assert.equal((await ingest(w, [{ op: "drop" }])).status, 400)
  assert.equal(
    (await ingest(w, [{ op: "writeState", key: "version", value: 1 }])).status,
    400,
    "the plugin may write only its own state",
  )
  assert.equal((await ingest(w, [{ op: "products", seq: -1, ids: [], records: [] }])).status, 400)
  assert.equal((await ingest(w, [])).status, 400)
  const off = worker({ secret: "" })
  assert.equal((await ingest(off, [{ op: "seq" }])).status, 503, "no secret configured: refused, never open")
})

test("the read API answers from the copy, for a publishable key's channels, with CORS for the shop", async () => {
  const w = worker()
  assert.equal((await seed(w, "shirt", "mug")).status, 200)
  const list = await w.read("/catalog/products?country=dk&sort=title")
  assert.equal(list.status, 200)
  assert.deepEqual(
    (await list.json<ListBody>()).products.map(p => p.handle),
    ["mug", "shirt"],
  )
  const one = await (await w.read("/catalog/products/shirt?region_id=reg_eu")).json<any>()
  assert.deepEqual([one.product.title, one.product.currency, one.product.variants[0].amount], ["shirt", "eur", 10])
  assert.deepEqual((await (await w.read("/catalog/regions")).json<any>()).regions, [EU])
  assert.equal((await w.read("/catalog/products/nope?region_id=reg_eu")).status, 404)
  assert.equal((await w.read("/catalog/products")).status, 400, "a region is required")
  assert.equal((await w.read("/catalog/products?region_id=reg_us")).status, 400)
  assert.equal((await w.read("/catalog/products?country=dk", {})).status, 400, "a key is required")
  for (const path of ["/catalog/products?country=dk", "/catalog/categories", "/catalog/regions"]) {
    const other = await w.read(path, { "x-publishable-api-key": "pk_other" })
    assert.deepEqual([other.status, other.headers.get("cache-control")], [401, "no-store"], "a key the catalog knows")
  }
  assert.equal((await w.read("/catalog/products?country=dk&size=500")).status, 400)
  assert.equal((await w.read("/catalog/products?country=dk&sort=random")).status, 400)
  assert.deepEqual(await (await w.read("/catalog/variants/mug_v/channel")).json<any>(), { sales_channel_id: "sc_1" })
  const cors = await w.read("/catalog/regions", { "x-publishable-api-key": KEY, origin: "https://shop.example" })
  assert.equal(cors.headers.get("access-control-allow-origin"), "https://shop.example")
  assert.equal(cors.headers.get("vary"), "x-publishable-api-key, x-medusa-locale, Origin")
  const other = await w.read("/catalog/regions", { "x-publishable-api-key": KEY, origin: "https://evil.example" })
  assert.equal(other.headers.get("access-control-allow-origin"), null)
  assert.equal(other.headers.get("vary"), "x-publishable-api-key, x-medusa-locale, Origin")
  const noOrigin = await w.read("/catalog/regions", { "x-publishable-api-key": KEY })
  assert.equal(noOrigin.headers.get("access-control-allow-origin"), null)
  assert.equal(
    noOrigin.headers.get("vary"),
    "x-publishable-api-key, x-medusa-locale, Origin",
    "Vary: Origin even without Origin header when allowlist is active",
  )
  assert.equal((await w.read("/catalog/products/%E0%A4%A?country=dk")).status, 400, "malformed percent encoding")
  assert.equal((await w.read("/catalog/variants/%ZZ/channel")).status, 400, "malformed percent encoding")
  assert.deepEqual(
    (await (await w.read("/catalog/products?country=dk&q=&sort=title")).json<ListBody>()).products.map(p => p.handle),
    ["mug", "shirt"],
    "empty q returns unfiltered list",
  )
  const pre = await w.fetch("https://catalog.example/catalog/products", {
    method: "OPTIONS",
    headers: { origin: "https://shop.example" },
  })
  assert.deepEqual(
    [pre.status, pre.headers.get("access-control-allow-headers")],
    [204, "x-publishable-api-key, x-medusa-locale"],
  )
  assert.equal((await w.fetch("https://catalog.example/catalog/products", { method: "POST" })).status, 405)
  assert.equal((await w.read("/elsewhere")).status, 404)
})

test("reads are cached until the catalog changes: a change moves the version, and the cache key with it", async () => {
  const store = new Map<string, Response>()
  const cache = {
    match: async (r: Request) => store.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => void store.set(r.url, res),
  }
  Object.assign(globalThis, { caches: { default: cache } })
  try {
    const w = worker()
    await seed(w, "a")
    const first = await w.read("/catalog/products?country=dk")
    assert.equal(first.headers.get("x-cache"), "MISS")
    assert.equal((await w.read("/catalog/products?country=dk")).headers.get("x-cache"), "HIT")
    await sleep(1100) // an isolate trusts the version it read for a second
    await seed(w, "a", "b")
    const after = await w.read("/catalog/products?country=dk")
    assert.equal(after.headers.get("x-cache"), "MISS")
    assert.deepEqual((await after.json<ListBody>()).products.map(p => p.id).sort(), ["a", "b"])
    assert.match(first.headers.get("cache-control") ?? "", /max-age=10/)
    // Unrecognized query parameters must not bust the edge cache
    assert.equal((await w.read("/catalog/products?country=dk&utm_source=foo&cb=123")).headers.get("x-cache"), "HIT")
  } finally {
    Reflect.deleteProperty(globalThis, "caches")
  }
})

test("ingest rejects unsigned requests before reading body and enforces 10 MB streaming cap", async () => {
  const w = worker()
  let readCalled = false
  const stream = new ReadableStream(
    {
      pull(controller) {
        readCalled = true
        controller.enqueue(new Uint8Array(1024))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const unsigned = await w.fetch("https://catalog.example/__medusa-edge/ingest", {
    method: "POST",
    body: stream,
    // @ts-expect-error -- Node fetch requires duplex for ReadableStream
    duplex: "half",
  })
  assert.equal(unsigned.status, 401)
  assert.equal(readCalled, false, "unsigned request must not read body stream")

  // Invalid/oversized Content-Length with valid headers is rejected with 413
  const signedHeaders = await sign(SECRET, "{}")
  const huge = await w.fetch("https://catalog.example/__medusa-edge/ingest", {
    method: "POST",
    headers: { ...signedHeaders, "content-length": String(20 * 2 ** 20) },
    body: "{}",
  })
  assert.equal(huge.status, 413)
})
