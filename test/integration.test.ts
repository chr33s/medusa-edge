import test, { after, before } from "node:test"
import assert from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { createTestHarness } from "wrangler"
import { createReplicator } from "../src/plugin/replicate.ts"
import { remoteSink } from "../src/plugin/sink.ts"
import { readEnvFile } from "../src/cli.ts"
import { fakeMedusa, KEY } from "./fixtures.ts"
import type { ListBody } from "./fixtures.ts"

// The Worker that `medusa-edge init` writes, bundled by wrangler from the built package, in workerd with a local D1.
const root = path.resolve(import.meta.dirname, "..")
const ORIGIN = "https://catalog.example"
const server = createTestHarness()
let shop: string, secret: string

const read = (url: string, headers: Record<string, string> = { "x-publishable-api-key": KEY }) =>
  server.fetch(ORIGIN + url, { headers })
const list = async (query: string) => {
  const res = await read(`/catalog/products?country=dk&${query}`)
  const body = await res.text()
  assert.equal(res.status, 200, body)
  const parsed: ListBody = JSON.parse(body)
  return parsed
}
const replicator = (m: ReturnType<typeof fakeMedusa>) =>
  createReplicator({
    query: m.query,
    debounceMs: 1,
    sink: remoteSink({
      url: ORIGIN,
      secret,
      fetch: async (input, init) => {
        const req = new Request(input, init)
        const res = await server.fetch(req.url, {
          method: req.method,
          headers: Object.fromEntries(req.headers),
          body: await req.text(),
        })
        return new Response(await res.text(), { status: res.status, headers: Object.fromEntries(res.headers) })
      },
    }),
  })

before(async () => {
  shop = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "medusa-edge-shop-")))
  // Its own build, laid out as npm installs it: layout.test.ts empties dist/ while this file runs.
  const pkg = path.join(shop, "node_modules", "medusa-edge")
  fs.mkdirSync(pkg, { recursive: true })
  for (const f of ["package.json", "migrations", "template"]) {
    fs.cpSync(path.join(root, f), path.join(pkg, f), { recursive: true })
  }
  execFileSync(
    process.execPath,
    [
      path.join(root, "node_modules", "tsrs", "bin", "tsrs"),
      "-p",
      path.join(root, "tsconfig.build.json"),
      "--outDir",
      path.join(pkg, "dist"),
    ],
    { stdio: "inherit" },
  )
  execFileSync(
    process.execPath,
    [path.join(pkg, "dist", "cli.js"), "init", "--name", "shop-catalog", "--cors", "https://shop.example"],
    { cwd: shop, stdio: "pipe" },
  )
  secret = readEnvFile(path.join(shop, "edge", ".dev.vars")).MEDUSA_EDGE_SECRET
  await server.update({ root: path.join(shop, "edge"), workers: [{ configPath: "wrangler.jsonc" }] })
  await server.listen()
  await server.getWorker().applyD1Migrations("CATALOG")
})
after(async () => {
  await server.close()
  fs.rmSync(shop, { recursive: true, force: true })
})

test("the Worker init writes takes a sweep, serves it, and caches it until the catalog changes", async () => {
  const unsigned = await server.fetch(`${ORIGIN}/__medusa-edge/ingest`, {
    method: "POST",
    body: JSON.stringify({ ops: [{ op: "seq" }] }),
  })
  assert.equal(unsigned.status, 401)

  const m = fakeMedusa()
  for (const id of ["mug", "shirt"]) {
    m.store.products.set(id, m.product(id))
  }
  const r = replicator(m)
  await r.sweep()
  const url = "/catalog/products?country=dk&sort=title"
  const first = await read(url, { "x-publishable-api-key": KEY, origin: "https://shop.example" })
  assert.deepEqual(
    [first.status, first.headers.get("x-cache"), first.headers.get("access-control-allow-origin")],
    [200, "MISS", "https://shop.example"],
  )
  await first.text()
  // The Worker answers before it has stored the response.
  let cached = ""
  for (let i = 0; i < 40 && cached !== "HIT"; i++) {
    await sleep(50)
    const res = await read(url)
    await res.text()
    cached = res.headers.get("x-cache") ?? ""
  }
  assert.equal(cached, "HIT")

  const mug = m.store.products.get("mug")
  assert.ok(mug)
  mug.title = "Teacup"
  await r.schedule({ products: ["mug"] })
  const changed = await read(url)
  assert.equal(changed.headers.get("x-cache"), "MISS")
  await changed.text()
  assert.deepEqual(
    (await list("sort=title")).products.map(p => p.title),
    ["shirt", "Teacup"],
  )
  assert.deepEqual(
    (await list("q=teacup")).products.map(p => p.id),
    ["mug"],
  )
  assert.equal((await read("/catalog/products/mug?country=dk")).status, 200)

  m.store.products.delete("mug")
  await r.sweep()
  assert.equal((await read("/catalog/products/mug?country=dk")).status, 404)
  assert.deepEqual((await list("q=teacup")).products, [])
})

test("products too large for one batch are written over several, and all of them are listed and found", async () => {
  const m = fakeMedusa()
  const ids = Array.from({ length: 60 }, (_, i) => `big${String(i).padStart(2, "0")}`)
  for (const id of ids) {
    // About 60 KB each in UTF-8. The local D1 has no 2 MB parameter limit: projection.test.ts checks that.
    m.store.products.set(id, Object.assign(m.product(id), { description: `needle${id} ${"é ".repeat(20_000)}` }))
  }
  await replicator(m).sweep()
  assert.deepEqual(
    (await list("sort=title&size=100")).products.map(p => p.id),
    ids,
  )
  assert.deepEqual(
    (await list("q=needlebig59")).products.map(p => p.id),
    ["big59"],
  )
})
