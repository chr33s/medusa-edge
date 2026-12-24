import { sign } from "../sign.ts"
import { runOps } from "../ops.ts"
import type { Json, ProductRecord, ReferenceRow, StockRow } from "../types.ts"

export interface SweepResult {
  id: string
  at: string
  ms: number
  products: number
  drifted: number
  examples: Array<string>
}
export interface SweepRunning {
  id: string
  after: string | null
  at: number
}
export interface SinkState {
  sweep: SweepResult
  "sweep-running": SweepRunning
  "price-list-checked": number
}
export type ClaimSweepResult = { claimed: true } | { claimed: false; running: string }

export interface Sink {
  seq(): Promise<number>
  products(a: {
    seq: number
    ids: Array<string>
    records: Array<ProductRecord>
  }): Promise<{ changed: Array<string>; removed: Array<string>; unchanged: number }>
  stock(a: { seq: number; variantIds: Array<string>; rows: Array<StockRow> }): Promise<null>
  reference(a: { seq?: number; rows: Array<ReferenceRow> }): Promise<number>
  claimSweep(a: { id: string; force: boolean; staleMs: number }): Promise<ClaimSweepResult>
  notSeenSince(seq: number): Promise<Array<string>>
  productsInChannels(ids: Array<string>): Promise<Array<string>>
  productsInCollections(ids: Array<string>): Promise<Array<string>>
  readState<K extends keyof SinkState>(key: K): Promise<SinkState[K] | null>
  writeState<K extends keyof SinkState>(key: K, value: SinkState[K]): Promise<null>
  batch(ops: Array<object>): Promise<Array<unknown>>
}

const sinkOf = (call: (ops: Array<object>) => Promise<Array<unknown>>): Sink => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- result matches the named op
  const one = async <T>(op: object) => (await call([op]))[0] as T
  return {
    seq: () => one({ op: "seq" }),
    products: a => one({ op: "products", ...a }),
    stock: a => one({ op: "stock", ...a }),
    reference: a => one({ op: "reference", ...a }),
    claimSweep: a => one({ op: "claimSweep", ...a }),
    notSeenSince: seq => one({ op: "notSeenSince", seq }),
    productsInChannels: ids => one({ op: "productsInChannels", ids }),
    productsInCollections: ids => one({ op: "productsInCollections", ids }),
    readState: key => one({ op: "readState", key }),
    writeState: (key, value) => one({ op: "writeState", key, value }),
    batch: ops => call(ops),
  }
}

const sleep = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms)
  })
const resultsOf = (body: unknown) =>
  typeof body === "object" && body !== null && "results" in body && Array.isArray(body.results)
    ? (body.results as Array<unknown>)
    : undefined

export interface RemoteSinkOptions {
  url: string
  secret: string
  ingest?: string
  fetch?: typeof fetch
  retries?: number
  backoffMs?: number
  timeoutMs?: number
}

export function remoteSink({
  url,
  secret,
  ingest = "/__medusa-edge/ingest",
  fetch: f = globalThis.fetch,
  retries = 3,
  backoffMs = 500,
  timeoutMs = 30_000,
}: RemoteSinkOptions): Sink {
  if (!ingest.startsWith("/") || ingest.startsWith("//")) {
    throw new Error(`medusa-edge: ingest must be a relative path starting with /: ${ingest}`)
  }
  const base = new URL(url)
  const endpoint = new URL(ingest, base)
  if (endpoint.origin !== base.origin) {
    throw new Error(`medusa-edge: ingest must stay on the Worker's origin: ${ingest}`)
  }
  if (endpoint.protocol !== "https:" && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(endpoint.hostname)) {
    throw new Error(`medusa-edge: the Worker's url must be https: ${url}`)
  }
  return sinkOf(async ops => {
    const body = JSON.stringify({ ops })
    for (let attempt = 0; ; attempt++) {
      let status = 0
      let message: string
      try {
        const res = await f(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...(await sign(secret, body)) },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        })
        status = res.status
        if (res.ok) {
          const results = resultsOf(await res.json())
          if (results) {
            return results
          }
          message = "an answer without results"
        } else {
          message = (await res.text()).slice(0, 300)
        }
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      const final =
        (status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 408 && status !== 429)
      if (final || attempt >= retries) {
        throw new Error(`medusa-edge: ${endpoint.origin} answered ${status || "nothing"}: ${message}`)
      }
      await sleep(backoffMs * 4 ** attempt)
    }
  })
}

export const localSink = (db: D1Database | (() => D1Database | undefined)): Sink =>
  sinkOf(async ops => {
    const resolved = typeof db === "function" ? db() : db
    if (!resolved) {
      throw new Error("medusa-edge: D1 binding is not available")
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions -- ops are plain JSON payloads
    return (await runOps(resolved, ops as unknown as Json)).results
  })
