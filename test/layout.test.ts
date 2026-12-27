import test from "node:test"
import assert from "node:assert"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"

const root = path.resolve(import.meta.dirname, "..")
const require = createRequire(import.meta.url)

interface PluginFile {
  default?: unknown
  config?: { event?: Array<string>; name?: string; context?: { subscriberId?: string } }
  GET?: unknown
  POST?: unknown
}

test("the plugin's subscriber, jobs and route are where Medusa looks, and load", () => {
  execFileSync(process.execPath, [path.join(root, "scripts/build.ts")], { stdio: "ignore" })
  const at = (f: string) => {
    const file: PluginFile = require(path.join(root, ".medusa/server/src", f))
    return file
  }
  const sub = at("subscribers/catalog.js")
  assert.equal(typeof sub.default, "function")
  assert.ok(sub.config?.event?.includes("product.updated"))
  assert.equal(sub.config?.context?.subscriberId, "medusa-edge-catalog")
  for (const [f, name] of [
    ["jobs/sweep.js", "medusa-edge-sweep"],
    ["jobs/price-list-dates.js", "medusa-edge-price-list-dates"],
    ["jobs/reference.js", "medusa-edge-reference"],
  ]) {
    const job = at(f)
    assert.deepEqual([typeof job.default, job.config?.name], ["function", name])
  }
  const route = at("api/admin/medusa-edge/projection/route.js")
  assert.deepEqual([typeof route.GET, typeof route.POST], ["function", "function"])
  assert.ok(!fs.existsSync(path.join(root, ".medusa/server/package.json")), "the package's own type: module applies")
})

test("what npm publishes: JavaScript, declarations, the plugin, the migrations; no TypeScript sources or tests", () => {
  const [{ files }]: Array<{ files: Array<{ path: string }> }> = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }),
  )
  const names = files.map(f => f.path)
  for (const f of [
    ".medusa/server/src/subscribers/catalog.js",
    "dist/worker.js",
    "dist/worker.d.ts",
    "dist/read.d.ts",
    "dist/sign.js",
    "dist/sign.d.ts",
    "dist/types.d.ts",
    "dist/plugin/index.js",
    "dist/cli.js",
    "migrations/0001_init.sql",
    "template/wrangler.jsonc",
    "template/gitignore",
    "LICENSE",
  ]) {
    assert.ok(names.includes(f), f)
  }
  assert.ok(!names.some(n => n.startsWith("test/") || n.startsWith("src/") || n.startsWith("scripts/")))
})
