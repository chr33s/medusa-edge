import { verify, VISITOR } from "./sign.ts"

const PERIOD_MS = 60_000
const MAX_KEYS = 10_000
/** Uncached lists and facets a minute, where the Worker has no rate limiting binding: the numbers template/wrangler.jsonc has. */
export const CLIENT_LIMIT = 100
export const TOTAL_LIMIT = 1200

export type Limiter = { limit(o: { key: string }): Promise<{ success: boolean }> }
export const isLimiter = (v: unknown): v is Limiter =>
  typeof v === "object" && v !== null && "limit" in v && typeof v.limit === "function"

/** Counts in this isolate only: weaker than a binding, which counts for a whole Cloudflare location. */
export function localLimiter(max: number, now = Date.now): Limiter {
  let counts = new Map<string, number>(),
    ends = 0
  return {
    async limit({ key }) {
      if (now() >= ends || counts.size >= MAX_KEYS) {
        counts = new Map()
        ends = now() + PERIOD_MS
      }
      const n = (counts.get(key) ?? 0) + 1
      counts.set(key, n)
      return { success: n <= max }
    },
  }
}

/** An IPv6 client has at least a /64 to itself and often a /56, so its addresses count as one. A port isn't part of the client. */
export function network(from: string): string {
  const v4 = /(?:^|:)(\d+\.\d+\.\d+\.\d+)\]?(?::\d+)?$/.exec(from)
  if (v4) {
    return v4[1]
  }
  const address = /^\[(.*)\](?::\d+)?$/.exec(from)?.[1] ?? from
  if (!address.includes(":")) {
    return address
  }
  const [head, tail] = address.split("::").map(s => s.split(":").filter(Boolean))
  const groups = [...head, ...Array.from({ length: 8 - head.length - (tail?.length ?? 0) }, () => "0"), ...(tail ?? [])]
  const n = groups.slice(0, 4).map(g => Number.parseInt(g, 16))
  return `${n[0].toString(16)}:${n[1].toString(16)}:${n[2].toString(16)}:${(n[3] & 0xff_00).toString(16)}::/56`
}

let warned = false
/**
 * Whom a request counts against. A server that renders the shop asks for all its visitors from one address, so it may
 * name the visitor, signed: unsigned, anyone could name a new one each time.
 */
export async function clientOf(req: Request, secret: string | undefined): Promise<{ via: string; address: string }> {
  const visitor = req.headers.get(VISITOR)
  if (visitor) {
    if (await verify(secret, `visitor:${visitor}`, req.headers)) {
      return { via: "server", address: network(visitor) }
    }
    if (!warned) {
      warned = true
      console.warn("medusa-edge: a visitor's signature is wrong: check the visitor secret and the server's clock")
    }
  }
  return { via: "direct", address: network(req.headers.get("cf-connecting-ip") ?? "unknown") }
}
