#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { isObject, parseJson } from "./json.ts"
import type { Json } from "./types.ts"

const COMPATIBILITY_DATE = "2026-12-01"
const ROOT = path.resolve(import.meta.dirname, "..")
const posix = (p: string) => p.split(path.sep).join("/")
function die(m: string): never {
  console.error("medusa-edge: " + m)
  return process.exit(1)
}

export function parseJsonc(text: string): Json {
  let out = "",
    i = 0
  const skip = (pos: number) => {
    while (pos < text.length) {
      if (/\s/.test(text[pos])) {
        pos++
      } else if (text.startsWith("//", pos)) {
        const j = text.indexOf("\n", pos)
        pos = j < 0 ? text.length : j + 1
      } else if (text.startsWith("/*", pos)) {
        const j = text.indexOf("*/", pos + 2)
        pos = j < 0 ? text.length : j + 2
      } else {
        break
      }
    }
    return pos
  }
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      const m = /^"(?:\\.|[^"\\])*"/.exec(text.slice(i))
      if (!m) {
        throw new Error("unterminated string")
      }
      out += m[0]
      i += m[0].length
    } else if (text.startsWith("//", i)) {
      const j = text.indexOf("\n", i)
      i = j < 0 ? text.length : j
    } else if (text.startsWith("/*", i)) {
      const j = text.indexOf("*/", i + 2)
      i = j < 0 ? text.length : j + 2
    } else if (c === ",") {
      const next = text[skip(i + 1)]
      if (next !== "}" && next !== "]") {
        out += c
      }
      i++
    } else {
      out += c
      i++
    }
  }
  return parseJson(out)
}

export function readEnvFile(file: string): Record<string, string> {
  if (!fs.existsSync(file)) {
    return {}
  }
  const out: Record<string, string> = {}
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (m && !line.trim().startsWith("#")) {
      out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2")
    }
  }
  return out
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const isValidOrigin = (raw: string) => {
  const o = raw.trim()
  if (o === "*") {
    return true
  }
  if (!o || /[\s"'\\]/.test(o)) {
    return false
  }
  try {
    const u = new URL(o)
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === o
  } catch {
    return false
  }
}
const jsonEscape = (s: string) => JSON.stringify(s).slice(1, -1)
const UNSET_ID = "REPLACE_WITH_D1_ID"
/** The CATALOG database of a wrangler config, as far as the text names one. */
function catalogDb(text: string) {
  let cfg: Json
  try {
    cfg = parseJsonc(text)
  } catch {
    return undefined
  }
  const config = isObject(cfg) ? cfg : {}
  const db = (Array.isArray(config.d1_databases) ? config.d1_databases : [])
    .filter(isObject)
    .find(d => d.binding === "CATALOG")
  return db
    ? {
        config,
        name: typeof db.database_name === "string" ? db.database_name : undefined,
        id: typeof db.database_id === "string" ? db.database_id : undefined,
      }
    : undefined
}

export interface InitOptions {
  dir?: string
  name?: string
  cors?: string
  force?: boolean
  cwd?: string
}

export function init({ dir = "edge", name, cors = "", force = false, cwd = process.cwd() }: InitOptions = {}): {
  dir: string
  files: Array<string>
} {
  const out = path.resolve(cwd, dir)
  let pkgName: string | undefined
  try {
    const pkg = parseJson(fs.readFileSync(path.join(cwd, "package.json"), "utf8"))
    pkgName = isObject(pkg) && typeof pkg.name === "string" ? pkg.name : undefined
  } catch {
    // Fallback to directory name when package.json is absent or invalid.
  }
  name ??= `${
    String(pkgName ?? path.basename(cwd))
      .toLowerCase()
      .replace(/^@[^/]+\//, "")
      .replaceAll(/[^a-z0-9-]+/g, "-")
      .replaceAll(/^-+|-+$/g, "") || "medusa"
  }-catalog`
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) {
    die(`--name must be lowercase letters, digits and dashes, starting with a letter: ${name}`)
  }
  if (cors && !cors.split(",").every(isValidOrigin)) {
    die(`--cors must be origins (https://shop.example.com), comma separated, or *: ${cors}`)
  }
  if (fs.existsSync(out) && fs.readdirSync(out).length && !force) {
    die(`${out} is not empty (--force writes over the files init makes)`)
  }
  const installed = fs.existsSync(path.join(cwd, "node_modules", "medusa-edge"))
    ? path.join(cwd, "node_modules", "medusa-edge")
    : ROOT
  // Workers of one account that name the same rate limiting namespace share its counts.
  const namespace = (limit: string) =>
    String(1 + (crypto.createHash("sha256").update(`${name} ${limit}`).digest().readUInt32BE() >>> 1))
  const vars: Record<string, string> = {
    NAME: name,
    CLIENTLIMIT: namespace("client"),
    TOTALLIMIT: namespace("total"),
    DATE: COMPATIBILITY_DATE,
    CORS: cors,
    DIR: posix(path.relative(cwd, out)) || ".",
    MIGRATIONS: posix(path.relative(out, path.join(installed, "migrations"))),
    ROOT: posix(path.relative(out, cwd)) || ".",
  }
  const fill = (s: string, escapeJson = false) =>
    s.replaceAll(/\{\{([A-Z]+)\}\}/g, (m, k: string) => {
      const v = vars[k]
      return v === undefined ? m : escapeJson ? jsonEscape(v) : v
    })
  fs.mkdirSync(out, { recursive: true })
  // Writing over a deployed setup keeps its database: the same name can't be created again.
  const cfgFile = path.join(out, "wrangler.jsonc")
  const before = fs.existsSync(cfgFile) ? catalogDb(fs.readFileSync(cfgFile, "utf8")) : undefined
  const keptId = before?.name === name && before.id && UUID.test(before.id) ? before.id : undefined
  const files: Array<string> = []
  for (const f of fs.readdirSync(path.join(ROOT, "template"))) {
    const to = f === "gitignore" ? ".gitignore" : f // npm strips dotfiles named .gitignore when packing
    let text = fill(fs.readFileSync(path.join(ROOT, "template", f), "utf8"), to === "wrangler.jsonc")
    if (to === "wrangler.jsonc" && keptId) {
      text = text.replace(UNSET_ID, keptId)
    }
    fs.writeFileSync(path.join(out, to), text)
    files.push(to)
  }
  const devVars = path.join(out, ".dev.vars")
  if (!readEnvFile(devVars).MEDUSA_EDGE_SECRET) {
    const existed = fs.existsSync(devVars)
    if (existed) {
      fs.chmodSync(devVars, 0o600)
    }
    const existing = existed ? fs.readFileSync(devVars, "utf8") : ""
    const prefix = existing && !existing.endsWith("\n") ? "\n" : ""
    fs.appendFileSync(devVars, `${prefix}MEDUSA_EDGE_SECRET=${crypto.randomBytes(32).toString("hex")}\n`, {
      mode: 0o600,
    })
    fs.chmodSync(devVars, 0o600)
    files.push(".dev.vars")
  }
  return { dir: out, files: files.sort() }
}

/** Wrangler's own script, from the nearest node_modules: run with node, since npx is a .cmd file on Windows, which execFile can't start. */
function wranglerBin(from: string): string | undefined {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const pkgFile = path.join(dir, "node_modules", "wrangler", "package.json")
    if (fs.existsSync(pkgFile)) {
      const pkg = parseJson(fs.readFileSync(pkgFile, "utf8"))
      const bin = isObject(pkg) ? pkg.bin : undefined
      const rel =
        typeof bin === "string" ? bin : isObject(bin) && typeof bin.wrangler === "string" ? bin.wrangler : undefined
      if (rel) {
        return path.join(path.dirname(pkgFile), rel)
      }
    }
    if (path.dirname(dir) === dir) {
      return undefined
    }
  }
}

function wrangler(args: Array<string>, { cwd, input }: { cwd: string; input?: string }) {
  try {
    const bin = wranglerBin(cwd) ?? wranglerBin(ROOT)
    if (!bin) {
      return { ok: false, output: "wrangler isn't installed: npm install --save-dev wrangler" }
    }
    return {
      ok: true,
      output: execFileSync(process.execPath, [bin, ...args], {
        cwd,
        encoding: "utf8",
        input,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: { ...process.env, CI: "true", WRANGLER_HIDE_BANNER: "true" },
        maxBuffer: 64 * 2 ** 20,
      }),
    }
  } catch (error) {
    const printed = (k: "stdout" | "stderr") => {
      const v: unknown =
        typeof error === "object" && error !== null ? Object.getOwnPropertyDescriptor(error, k)?.value : undefined
      return typeof v === "string" ? v : ""
    }
    return { ok: false, output: [printed("stdout"), printed("stderr")].filter(Boolean).join("\n") || String(error) }
  }
}

/** The id of a D1 database the account already has under this name. */
function existingDb(name: string, cwd: string): string | undefined {
  const r = wrangler(["d1", "list", "--json"], { cwd })
  if (!r.ok) {
    return undefined
  }
  try {
    const list = parseJson(r.output.slice(r.output.indexOf("[")))
    const found = (Array.isArray(list) ? list : []).filter(isObject).find(d => d.name === name)
    return typeof found?.uuid === "string" && UUID.test(found.uuid) ? found.uuid : undefined
  } catch {
    return undefined
  }
}

export function deploy({ dir = "edge" }: { dir?: string } = {}) {
  const cwd = path.resolve(dir),
    cfgFile = ["wrangler.jsonc", "wrangler.json"].map(f => path.join(cwd, f)).find(f => fs.existsSync(f))
  if (!cfgFile) {
    die(`no wrangler.jsonc in ${cwd}: run medusa-edge init first`)
  }
  const secret = readEnvFile(path.join(cwd, ".dev.vars")).MEDUSA_EDGE_SECRET
  if (!secret || secret.length < 32) {
    die(`${path.join(cwd, ".dev.vars")} has no MEDUSA_EDGE_SECRET of 32 characters or more`)
  }
  const text = fs.readFileSync(cfgFile, "utf8")
  const db = catalogDb(text),
    config = db?.config ?? {},
    dbName = db?.name
  if (!db || !dbName) {
    return die(`${path.basename(cfgFile)} has no D1 database bound as CATALOG, with a database_name`)
  }
  if (db.id === UNSET_ID) {
    const r = wrangler(["d1", "create", dbName], { cwd })
    const id = r.ok
      ? /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/.exec(r.output)?.[1]
      : existingDb(dbName, cwd)
    if (!id) {
      die(`wrangler d1 create ${dbName} failed:\n${r.output.slice(-1500)}`)
    }
    fs.writeFileSync(cfgFile, text.replace(UNSET_ID, id))
    console.log(`D1 database ${dbName}: ${id}${r.ok ? "" : " (it was there already)"}`)
  }
  const m = wrangler(["d1", "migrations", "apply", dbName, "--remote"], { cwd })
  if (!m.ok) {
    die(`wrangler d1 migrations apply failed:\n${m.output.slice(-1500)}`)
  }
  console.log(/No migrations to apply/i.test(m.output) ? "migrations: up to date" : "migrations: applied")
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "medusa-edge-"))
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true })
  const onSignal = (sig: NodeJS.Signals) => {
    cleanup()
    process.exit(sig === "SIGINT" ? 130 : 143)
  }
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  let d: ReturnType<typeof wrangler>
  try {
    const secrets = path.join(tmp, "secrets.json")
    fs.writeFileSync(secrets, JSON.stringify({ MEDUSA_EDGE_SECRET: secret }), { mode: 0o600 })
    d = wrangler(["deploy", "--secrets-file", secrets], { cwd })
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    // Before any exit: die() ends the process, and a finally block wouldn't run after it.
    cleanup()
  }
  if (!d.ok) {
    die(`wrangler deploy failed:\n${d.output.slice(-1500)}`)
  }
  const route = Array.isArray(config.routes) ? config.routes[0] : undefined
  const pattern = isObject(route) && typeof route.pattern === "string" ? route.pattern : undefined
  const url =
    /https:\/\/[^\s]+\.workers\.dev/.exec(d.output)?.[0] ??
    (pattern ? `https://${pattern.replace(/\/.*$/, "")}` : undefined)
  console.log(
    `deployed ${typeof config.name === "string" ? config.name : "the Worker"}${url ? ` at ${url}` : ""}\n\nFor Medusa (with the medusa-edge plugin):\n  MEDUSA_EDGE_URL=${url ?? "<the Worker's https origin>"}\n  MEDUSA_EDGE_SECRET=<in ${path.relative(process.cwd(), path.join(cwd, ".dev.vars"))}>`,
  )
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  const usage =
    "usage: medusa-edge init [dir] [--name <worker>] [--cors <origins>] [--force] | medusa-edge deploy [--dir <folder>]"
  let parsed
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        name: { type: "string" },
        cors: { type: "string" },
        force: { type: "boolean" },
        dir: { type: "string" },
      },
    })
  } catch (error) {
    die(`${error instanceof Error ? error.message : String(error)}\n${usage}`)
  }
  const {
    positionals: [cmd, first],
    values,
  } = parsed
  if (cmd === "init") {
    const r = init({ dir: first, name: values.name, cors: values.cors, force: values.force })
    const rel = path.relative(process.cwd(), r.dir) || "."
    console.log(
      `wrote ${rel}/: ${r.files.join(", ")}\n\nNext: npx wrangler login, then npx medusa-edge deploy --dir ${rel}`,
    )
  } else if (cmd === "deploy") {
    deploy({ dir: values.dir ?? first })
  } else {
    die(usage)
  }
}
