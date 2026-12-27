import test from "node:test"
import assert from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { init, parseJsonc, readEnvFile } from "../src/cli.ts"

const bin = path.join(import.meta.dirname, "../src/cli.ts")
interface WranglerConfig {
  name: string
  vars: { STORE_CORS: string }
  ratelimits: Array<{ name: string; namespace_id: string }>
  d1_databases: Array<{ binding: string; database_name: string; database_id: string; migrations_dir: string }>
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "medusa-edge-cli-"))
const cli = (argv: Array<string>, cwd: string) => spawnSync(process.execPath, [bin, ...argv], { cwd, encoding: "utf8" })

test("init writes the Worker, with names and paths filled in and a new secret", () => {
  const cwd = tmp()
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ name: "@acme/shop" }))
  const r = cli(["init", "--cors", "https://shop.example.com"], cwd)
  assert.equal(r.status, 0, r.stderr)
  const out = fs.realpathSync(path.join(cwd, "edge"))
  assert.deepEqual(fs.readdirSync(out).sort(), [".dev.vars", ".gitignore", "README.md", "worker.js", "wrangler.jsonc"])
  const text = JSON.stringify(parseJsonc(fs.readFileSync(path.join(out, "wrangler.jsonc"), "utf8")))
  const cfg: WranglerConfig = JSON.parse(text)
  assert.equal(cfg.name, "shop-catalog")
  assert.deepEqual(cfg.d1_databases[0], {
    binding: "CATALOG",
    database_name: "shop-catalog",
    database_id: "REPLACE_WITH_D1_ID",
    migrations_dir: path
      .relative(out, path.resolve(path.dirname(bin), "../migrations"))
      .split(path.sep)
      .join("/"),
  })
  assert.equal(cfg.vars.STORE_CORS, "https://shop.example.com")
  assert.deepEqual(
    cfg.ratelimits.map(l => l.name),
    ["READ_LIMIT", "READ_LIMIT_TOTAL"],
  )
  const ids = cfg.ratelimits.map(l => l.namespace_id)
  assert.ok(ids[0] !== ids[1] && ids.every(id => /^[1-9]\d*$/.test(id)), "a namespace each")
  assert.ok(
    fs.existsSync(path.resolve(out, cfg.d1_databases[0].migrations_dir, "0001_init.sql")),
    "migrations_dir points at the package's migrations",
  )
  assert.doesNotMatch(fs.readFileSync(path.join(out, "README.md"), "utf8"), /\{\{[A-Z]+\}\}/)
  const secret = readEnvFile(path.join(out, ".dev.vars")).MEDUSA_EDGE_SECRET
  assert.match(secret, /^[0-9a-f]{64}$/)
  assert.equal(fs.statSync(path.join(out, ".dev.vars")).mode & 0o077, 0, "private")
  assert.match(cli(["init"], cwd).stderr, /not empty/)
  assert.equal(cli(["init", "--force"], cwd).status, 0)
  assert.equal(readEnvFile(path.join(out, ".dev.vars")).MEDUSA_EDGE_SECRET, secret, "--force keeps the secret")
  const id = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
    file = path.join(out, "wrangler.jsonc")
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("REPLACE_WITH_D1_ID", id))
  assert.equal(cli(["init", "--force"], cwd).status, 0)
  assert.match(fs.readFileSync(file, "utf8"), new RegExp(`"database_id": "${id}"`), "--force keeps the database")
})

test("init refuses bad names and origins; deploy needs a config and a secret", () => {
  const cwd = tmp()
  assert.match(cli(["init", "--name", "Bad_Name"], cwd).stderr, /--name/)
  assert.match(cli(["init", "--cors", "shop.example.com"], cwd).stderr, /--cors/)
  assert.match(cli(["init", "--cors", 'https://shop.example.com","build":{}'], cwd).stderr, /--cors/)
  assert.match(cli(["deploy", "--dir", "edge"], cwd).stderr, /no wrangler\.jsonc/)
  init({ cwd, name: "x-catalog" })
  fs.writeFileSync(path.join(cwd, "edge", ".dev.vars"), "MEDUSA_EDGE_SECRET=short\n")
  assert.match(cli(["deploy", "--dir", "edge"], cwd).stderr, /32 characters/)
  assert.match(cli(["nope"], cwd).stderr, /usage/)
})

test("JSONC: comments and trailing commas, not inside strings", () => {
  assert.deepEqual(
    parseJsonc('{ // a\n "u": "https://x//y", "v": "a, ]", "w": "b,}", /* b */ "l": [1, 2, /* c */ ], }'),
    {
      u: "https://x//y",
      v: "a, ]",
      w: "b,}",
      l: [1, 2],
    },
  )
})

test("init appends MEDUSA_EDGE_SECRET on a new line when .dev.vars lacks a trailing newline", () => {
  const cwd = tmp()
  const out = path.join(cwd, "edge")
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, ".dev.vars"), "OTHER=1")
  init({ cwd, name: "x-catalog", force: true })
  const env = readEnvFile(path.join(out, ".dev.vars"))
  assert.equal(env.OTHER, "1")
  assert.match(env.MEDUSA_EDGE_SECRET, /^[0-9a-f]{64}$/)
})
