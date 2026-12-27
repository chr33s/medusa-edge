import { readState } from "./write.ts"
import { verifyBytes, verifyHeaders } from "./sign.ts"
import { BadRequest, isBadRequest, runOps } from "./ops.ts"
import { isObject, parseJson } from "./json.ts"
import { catalog, ftsQuery } from "./read.ts"
import { CLIENT_LIMIT, TOTAL_LIMIT, clientOf, isLimiter, localLimiter } from "./limit.ts"
import type { Limiter } from "./limit.ts"
import type { ListQuery, Reference, Sort } from "./read.ts"

const MAX_BODY = 10 * 2 ** 20
const VERSION_TTL_MS = 1000
const MAX_REF_CACHE = 64
const MAX_UNKNOWN_KEYS = 256
const dec = new TextDecoder()
const SORTS = new Set<string>(["new", "price", "-price", "title", "-title", "relevance"] satisfies Array<Sort>)
const isSort = (s: string): s is Sort => SORTS.has(s)
const bad = (m: string) => new BadRequest(m)
const decode = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    throw bad("invalid path encoding")
  }
}
const READ_VARY = "x-publishable-api-key, x-medusa-locale"

async function readBody(req: Request, maxBytes: number): Promise<Uint8Array | undefined> {
  if (!req.body) {
    return new Uint8Array(0)
  }
  const reader = req.body.getReader()
  const parts: Array<Uint8Array> = []
  let total = 0
  try {
    for (;;) {
      const step = await reader.read()
      if (step.done) {
        break
      }
      const chunk: unknown = step.value
      if (!ArrayBuffer.isView(chunk)) {
        continue
      }
      total += chunk.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      parts.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export type Env = object
const own = (env: object, name: string) => Object.getOwnPropertyDescriptor(env, name)
const isD1 = (v: unknown): v is D1Database => typeof v === "object" && v !== null && "prepare" in v && "batch" in v
const d1Of = (env: object, name: string): D1Database | undefined => {
  const v: unknown = own(env, name)?.value
  return isD1(v) ? v : undefined
}
const stringOf = (env: object, name: string): string | undefined => {
  const v: unknown = own(env, name)?.value
  return typeof v === "string" ? v : undefined
}

export interface CatalogWorkerOptions<E extends Env = Env> {
  /** D1 binding name (default: CATALOG) */
  binding?: string
  /** Shared secret variable name (default: MEDUSA_EDGE_SECRET) */
  secret?: string
  /** Name of the variable with the secret that servers sign a visitor's address with (default: MEDUSA_EDGE_VISITOR_SECRET) */
  visitorSecret?: string
  /** Rate limiting binding for one client's uncached lists and facets (default: READ_LIMIT) */
  readLimit?: string
  /** Rate limiting binding for all clients' uncached lists and facets (default: READ_LIMIT_TOTAL) */
  readLimitTotal?: string
  /** Read API base path (default: /catalog) */
  base?: string
  /** Ingest endpoint path (default: /__medusa-edge/ingest) */
  ingest?: string
  /** Browser Cache-Control max-age in seconds (default: 10) */
  maxAge?: number
  /** Fallback handler for unmatched routes (default: 404) */
  fallback?: (req: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>
}

export function createCatalogWorker<E extends Env = Env>(o: CatalogWorkerOptions<E> = {}) {
  const binding = o.binding ?? "CATALOG",
    secretVar = o.secret ?? "MEDUSA_EDGE_SECRET",
    visitorSecretVar = o.visitorSecret ?? "MEDUSA_EDGE_VISITOR_SECRET"
  const base = (o.base ?? "/catalog").replace(/\/$/, ""),
    ingestPath = o.ingest ?? "/__medusa-edge/ingest",
    maxAge = o.maxAge ?? 10
  let version: { v: string; bookmark: string; at: number } | undefined
  let refCacheVersion: string | undefined
  const refCache = new Map<string, Reference>()
  const unknownKeys = new Set<string>()
  let knownLocales: Set<string> | undefined
  const clearCaches = () => {
    version = undefined
    refCache.clear()
    unknownKeys.clear()
    knownLocales = undefined
    refCacheVersion = undefined
  }

  const dbOf = (env: Env): D1Database => {
    const db = d1Of(env, binding)
    if (!db) {
      throw new Error(`no D1 binding ${binding}`)
    }
    return db
  }
  // The version and the data are read in one session, so a replica that lags can't put old data under a new version.
  // A remembered version comes with its bookmark: a session from it reads nothing older.
  // Requests share the version once read, never the read itself: the runtime drops a request's I/O when its client
  // disconnects, and a promise of that I/O would then leave every other request that awaits it hanging.
  const versioned = async (db: D1Database) => {
    if (version && Date.now() - version.at < VERSION_TTL_MS) {
      return { v: version.v, session: db.withSession(version.bookmark) }
    }
    const session = db.withSession("first-unconstrained")
    const v = String((await readState(session, "version")) ?? 0),
      bookmark = session.getBookmark()
    if (v !== refCacheVersion) {
      refCache.clear()
      unknownKeys.clear()
      knownLocales = undefined
      refCacheVersion = v
    }
    version = bookmark ? { v, bookmark, at: Date.now() } : undefined
    return { v, session }
  }

  async function ingest(req: Request, env: Env) {
    const secret = stringOf(env, secretVar)
    if (!secret) {
      return json({ type: "not_configured", message: `${secretVar} is not set` }, 503)
    }
    if (!verifyHeaders(req.headers)) {
      return json({ type: "unauthorized", message: "bad or old signature" }, 401)
    }
    const contentLength = req.headers.get("content-length")
    if (contentLength !== null && (!/^\d+$/.test(contentLength.trim()) || Number(contentLength) > MAX_BODY)) {
      return json({ type: "too_large", message: "body over 10 MB" }, 413)
    }
    const raw = await readBody(req, MAX_BODY)
    if (!raw) {
      return json({ type: "too_large", message: "body over 10 MB" }, 413)
    }
    if (!(await verifyBytes(secret, raw, req.headers))) {
      return json({ type: "unauthorized", message: "bad or old signature" }, 401)
    }
    let parsed
    try {
      parsed = parseJson(dec.decode(raw))
    } catch {
      return json({ type: "invalid_data", message: "not JSON" }, 400)
    }
    const { results } = await runOps(dbOf(env), isObject(parsed) ? parsed.ops : undefined, clearCaches)
    return json({ results })
  }

  const perClient = { name: o.readLimit ?? "READ_LIMIT", local: localLimiter(CLIENT_LIMIT) },
    total = { name: o.readLimitTotal ?? "READ_LIMIT_TOTAL", local: localLimiter(TOTAL_LIMIT) }
  const within = async (env: Env, { name, local }: { name: string; local: Limiter }, key: string) => {
    const bound: unknown = own(env, name)?.value
    if (isLimiter(bound)) {
      try {
        return (await bound.limit({ key })).success
      } catch (error) {
        console.error(`medusa-edge: ${name}:`, error)
      }
    }
    return (await local.limit({ key })).success
  }
  // The client first: what it is refused doesn't use up the total. Visitors a server vouches for have a total of their
  // own, which direct clients can't use up. The host isn't in the keys: on a wildcard route a client can make up new ones.
  const admit = async (req: Request, env: Env) => {
    const { via, address } = await clientOf(req, stringOf(env, visitorSecretVar))
    return (await within(env, perClient, `${via} ${address}`)) && (await within(env, total, via))
  }

  async function read(req: Request, env: Env, ctx: ExecutionContext, path: string) {
    const u = new URL(req.url),
      key = req.headers.get("x-publishable-api-key") ?? u.searchParams.get("key")
    if (!key) {
      return json({ type: "not_allowed", message: "A publishable key is required: header x-publishable-api-key" }, 400)
    }
    const rawLocale = req.headers.get("x-medusa-locale") ?? u.searchParams.get("locale") ?? undefined
    const { v, session } = await versioned(dbOf(env))
    if (refCacheVersion === v && unknownKeys.has(key)) {
      return withHeaders(json({ type: "unauthorized", message: "A valid publishable key is required" }, 401), {
        "cache-control": "no-store",
        vary: READ_VARY,
        "x-cache": "MISS",
      })
    }
    const locale = rawLocale && knownLocales ? (knownLocales.has(rawLocale) ? rawLocale : undefined) : rawLocale
    const cacheKey = new URL(u.pathname, u.origin)
    for (const [name, val] of cacheParams(path, u.searchParams)) {
      cacheKey.searchParams.set(name, val)
    }
    cacheKey.searchParams.set("__key", key)
    cacheKey.searchParams.set("__locale", locale ?? "")
    cacheKey.searchParams.set("__v", v)
    cacheKey.searchParams.sort()
    const cache: Cache | undefined = typeof caches === "undefined" ? undefined : caches.default
    const keyReq = new Request(cacheKey, { method: "GET" })
    const hit = await cache?.match(keyReq)
    if (hit) {
      return withHeaders(hit, { "cache-control": `public, max-age=${maxAge}`, vary: READ_VARY, "x-cache": "HIT" })
    }
    const refKey = `${key}\0${locale ?? ""}`
    const cachedRef = refCacheVersion === v ? refCache.get(refKey) : undefined
    if (!cachedRef) {
      const exists = await session
        .prepare("SELECT 1 AS ok FROM reference WHERE kind = 'key' AND id = ?")
        .bind(key)
        .first<number>("ok")
      if (!exists) {
        if (refCacheVersion === v) {
          if (unknownKeys.size >= MAX_UNKNOWN_KEYS) {
            const oldest = unknownKeys.values().next().value
            if (oldest !== undefined) {
              unknownKeys.delete(oldest)
            }
          }
          unknownKeys.add(key)
        }
        return withHeaders(json({ type: "unauthorized", message: "A valid publishable key is required" }, 401), {
          "cache-control": "no-store",
          vary: READ_VARY,
          "x-cache": "MISS",
        })
      }
    }
    // These two go through the whole catalog, for as many different queries as a client can think of.
    if (isQuery(path) && !(await admit(req, env))) {
      return withHeaders(
        json({ type: "too_many_requests", message: "Too many requests: try again in a minute" }, 429),
        {
          "cache-control": "no-store",
          "retry-after": "60",
          vary: READ_VARY,
          "x-cache": "MISS",
        },
      )
    }
    const shop = catalog(session, { key, locale, reference: cachedRef })
    const res = await answer(shop, path, u.searchParams)
    if (!cachedRef && refCacheVersion === v) {
      const ref = await shop.reference()
      if (ref.known) {
        knownLocales = new Set(ref.locales.map(l => l.code))
        const effectiveLocale = locale && knownLocales.has(locale) ? locale : ""
        const normalizedRefKey = `${key}\0${effectiveLocale}`
        if (refCache.size >= MAX_REF_CACHE) {
          const oldest = refCache.keys().next().value
          if (oldest !== undefined) {
            refCache.delete(oldest)
          }
        }
        refCache.set(normalizedRefKey, ref)
      }
    }
    if (res.status === 200 && cache) {
      ctx.waitUntil(cache.put(keyReq, withHeaders(res.clone(), { "cache-control": "public, s-maxage=86400" })))
    }
    return withHeaders(res, {
      "cache-control": res.status === 200 ? `public, max-age=${maxAge}` : "no-store",
      vary: READ_VARY,
      "x-cache": "MISS",
    })
  }

  return {
    async fetch(req: Request, bindings: unknown, ctx: ExecutionContext): Promise<Response> {
      const u = new URL(req.url),
        env: Env = typeof bindings === "object" && bindings !== null ? bindings : {}
      try {
        if (u.pathname === ingestPath) {
          return req.method === "POST"
            ? await ingest(req, env)
            : json({ type: "not_allowed", message: "POST only" }, 405, { allow: "POST" })
        }
        if (u.pathname === base || u.pathname.startsWith(base + "/")) {
          const cors = corsHeaders(req, env)
          if (req.method === "OPTIONS") {
            return new Response(null, {
              status: 204,
              headers: {
                ...cors,
                "access-control-allow-methods": "GET, HEAD, OPTIONS",
                "access-control-allow-headers": "x-publishable-api-key, x-medusa-locale",
                "access-control-max-age": "86400",
              },
            })
          }
          if (req.method !== "GET" && req.method !== "HEAD") {
            return json({ type: "not_allowed", message: "GET only" }, 405, { allow: "GET, HEAD, OPTIONS", ...cors })
          }
          return withHeaders(await read(req, env, ctx, u.pathname.slice(base.length) || "/"), cors)
        }
        return o.fallback
          ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the bindings the Worker runs with, as its owner types them
            await o.fallback(req, env as E, ctx)
          : json({ type: "not_found", message: "Not found" }, 404)
      } catch (error) {
        if (isBadRequest(error)) {
          return json({ type: "invalid_data", message: error.message }, error.status)
        }
        console.error("medusa-edge:", error)
        return json({ type: "unknown_error", message: "Something went wrong" }, 500)
      }
    },
  } satisfies ExportedHandler
}

const isQuery = (path: string) => path === "/products" || path === "/facets"
const needsRegion = (path: string) => isQuery(path) || path.startsWith("/products/")

const asSet = (v: Array<string> | undefined) => [...new Set(v)].sort().join(",")

/** What the answer depends on, spelled one way: anything else in the URL, or another spelling, must not miss the cache. */
function cacheParams(path: string, p: URLSearchParams): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const add = (name: string, v: string | number | undefined) => {
    if (v !== undefined && v !== "") {
      out.push([name, String(v)])
    }
  }
  if (needsRegion(path)) {
    const regionId = p.get("region_id")
    add(regionId ? "region_id" : "country", regionId || p.get("country")?.toLowerCase())
  }
  if (!isQuery(path)) {
    return out
  }
  const { q, sort, page, size, collection, category, filters = {} } = listQuery(p)
  if (q !== undefined) {
    out.push(["q", ftsQuery(q)]) // empty if q has no words: then nothing matches, unlike without q
  }
  add("collection", collection)
  add("category", category)
  add("values", asSet(filters.values))
  add("tags", asSet(filters.tags))
  add("categories", filters.categories?.join(",")) // in order: only the first 50 below them count
  add("min", filters.min)
  add("max", filters.max)
  add("sale", filters.sale ? "true" : undefined)
  if (path === "/products") {
    const byDefault = q === undefined ? "new" : "relevance"
    add("sort", q === undefined && sort === "relevance" ? "new" : (sort ?? byDefault))
    add("page", page)
    add("size", size)
  }
  return out
}

async function answer(shop: ReturnType<typeof catalog>, path: string, p: URLSearchParams): Promise<Response> {
  const ref = await shop.reference()
  if (!ref.known) {
    return json({ type: "unauthorized", message: "A valid publishable key is required" }, 401)
  }
  if (path === "/regions") {
    return json({ regions: ref.regions })
  }
  if (path === "/collections") {
    return json({ collections: ref.collections })
  }
  if (path === "/categories") {
    return json({ categories: ref.categories })
  }
  if (path === "/locales") {
    return json({ locales: ref.locales })
  }
  let m = /^\/variants\/([^/]+)\/channel$/.exec(path)
  if (m) {
    const id = await shop.channelFor(decode(m[1]))
    return id
      ? json({ sales_channel_id: id })
      : json({ type: "not_found", message: "No such variant for this key" }, 404)
  }
  const regionId = p.get("region_id"),
    country = p.get("country")?.toLowerCase()
  const region = regionId
    ? ref.regions.find(r => r.id === regionId)
    : country
      ? ref.regions.find(r => r.countries.some(c => c.code === country))
      : undefined
  if (needsRegion(path) && !region) {
    return json(
      { type: "invalid_data", message: regionId || country ? "No such region" : "region_id or country is required" },
      400,
    )
  }
  if (!region) {
    return json({ type: "not_found", message: "Not found" }, 404)
  }
  if (isQuery(path)) {
    const query = listQuery(p)
    return json(path === "/products" ? await shop.list(region, query) : await shop.facets(region, query))
  }
  m = /^\/products\/([^/]+)$/.exec(path)
  if (m) {
    const product = await shop.product(region, decode(m[1]))
    return product ? json({ product }) : json({ type: "not_found", message: "No such product" }, 404)
  }
  return json({ type: "not_found", message: "Not found" }, 404)
}

function listQuery(p: URLSearchParams): ListQuery {
  const csv = (k: string) => {
    const v = p.get(k)
    return v
      ? v
          .split(",")
          .map(s => s.trim())
          .filter(Boolean)
          .slice(0, 50)
      : undefined
  }
  const number = (k: string) => {
    const v = p.get(k)
    if (v === null || v === "") {
      return undefined
    }
    const n = Number(v)
    if (!Number.isFinite(n)) {
      throw bad(`${k} must be a number`)
    }
    return n
  }
  const sort = p.get("sort") ?? undefined
  if (sort !== undefined && !isSort(sort)) {
    throw bad(`sort must be one of ${[...SORTS].join(", ")}`)
  }
  const page = number("page") ?? 1,
    size = number("size") ?? 24
  if (!Number.isInteger(page) || page < 1 || page > 1000) {
    throw bad("page must be 1 to 1000")
  }
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    throw bad("size must be 1 to 100")
  }
  return {
    collection: p.get("collection") || undefined,
    category: p.get("category") || undefined,
    q: p.get("q") || undefined,
    sort,
    page,
    size,
    filters: {
      values: csv("values"),
      tags: csv("tags"),
      categories: csv("categories"),
      min: number("min"),
      max: number("max"),
      sale: p.get("sale") === "true",
    },
  }
}

const EXPOSE = { "access-control-expose-headers": "retry-after" }
function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get("origin"),
    allowed = (stringOf(env, "STORE_CORS") ?? "")
      .split(",")
      .map(s => s.trim())
      .filter(Boolean)
  if (!allowed.length) {
    return {}
  }
  if (allowed.includes("*")) {
    return origin ? { "access-control-allow-origin": "*", ...EXPOSE } : {}
  }
  return origin && allowed.includes(origin)
    ? { "access-control-allow-origin": origin, vary: "Origin", ...EXPOSE }
    : { vary: "Origin" }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers })
function withHeaders(res: Response, headers: Record<string, string>) {
  const h = new Headers(res.headers)
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "vary") {
      const existing = h.get("vary")
      if (existing) {
        const merged = [
          ...new Map(
            `${existing}, ${v}`
              .split(",")
              .map(s => s.trim())
              .filter(Boolean)
              .map(s => [s.toLowerCase(), s]),
          ).values(),
        ].join(", ")
        h.set("vary", merged)
        continue
      }
    }
    h.set(k, v)
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h })
}
