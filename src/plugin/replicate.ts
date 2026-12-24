import { readProducts, readReference, readStock, rows } from "./source.ts"
import type { ContainerLike, Query, ReadProductsOptions } from "./source.ts"
import type { Sink, SweepResult } from "./sink.ts"
import type { Locale } from "../types.ts"

export type { SweepResult }

export const PAGE = 100
const CLEANUP_BATCH = 500
const STALE_SWEEP_MS = 10 * 60_000

export interface Work {
  products?: Array<string>
  stock?: Array<string>
  reference?: boolean
}
export interface Logger {
  info(m: string): void
  warn(m: string): void
  error(m: string): void
}
export interface ReplicatorOptions {
  sink: Sink
  query: Query
  container?: ContainerLike
  logger?: Logger
  debounceMs?: number
  maxWaitMs?: number
}

const nothing = () => ({ products: new Set<string>(), stock: new Set<string>(), reference: false })

export function createReplicator({
  sink,
  query,
  container,
  logger = console,
  debounceMs = 250,
  maxWaitMs = 2000,
}: ReplicatorOptions) {
  async function projectStock(variantIds: Array<string>) {
    for (let i = 0; i < variantIds.length; i += PAGE) {
      const page = variantIds.slice(i, i + PAGE),
        seq = await sink.seq()
      await sink.stock({ seq, variantIds: page, rows: await readStock(query, page) })
    }
  }
  async function projectProducts(ids: Array<string>, readOpts: Omit<ReadProductsOptions, "container"> = {}) {
    const out = { changed: [] as Array<string>, removed: [] as Array<string>, unchanged: 0 }
    for (let i = 0; i < ids.length; i += PAGE) {
      const page = ids.slice(i, i + PAGE),
        seq = await sink.seq()
      const records = await readProducts(query, page, { ...readOpts, container })
      const r = await sink.products({ seq, ids: page, records })
      out.changed.push(...r.changed)
      out.removed.push(...r.removed)
      out.unchanged += r.unchanged
      const changedSet = new Set(r.changed)
      const stockIds = records.flatMap(p =>
        changedSet.has(p.doc.id) ? p.doc.variants.map(v => v.id) : p.doc.variants.filter(v => v.tracked).map(v => v.id),
      )
      if (stockIds.length) {
        await projectStock(stockIds)
      }
    }
    return out
  }
  const projectReference = async () => {
    const seq = await sink.seq()
    const refRows = await readReference(query, { container })
    await sink.reference({ seq, rows: refRows })
    return refRows
  }

  let pending = nothing()
  let waiters: Array<{ resolve(): void; reject(e: unknown): void }> = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let since: number | undefined
  let running = Promise.resolve()
  let inFlight = false
  let activeSweep: Promise<SweepResult | { skipped: true; running: string }> | undefined

  const hasPending = () => pending.products.size > 0 || pending.stock.size > 0 || pending.reference

  function scheduleTimer() {
    if (inFlight || !hasPending()) {
      return
    }
    since ??= Date.now()
    clearTimeout(timer)
    const wait = pending.products.size >= PAGE ? 0 : Math.max(0, Math.min(debounceMs, since + maxWaitMs - Date.now()))
    const t = setTimeout(flush, wait)
    if (typeof t === "object") {
      t.unref?.()
    }
    timer = t
  }

  function flush() {
    clearTimeout(timer)
    timer = since = undefined
    if (inFlight || !hasPending()) {
      return
    }
    inFlight = true
    const take = pending,
      told = waiters
    pending = nothing()
    waiters = []
    running = (async () => {
      try {
        if (take.reference) {
          await projectReference()
        }
        if (take.products.size) {
          await projectProducts([...take.products])
        }
        if (take.stock.size) {
          await projectStock([...take.stock])
        }
        told.forEach(w => w.resolve())
      } catch (error) {
        told.forEach(w => w.reject(error))
      } finally {
        inFlight = false
        scheduleTimer()
      }
    })()
  }

  function schedule(work: Work): Promise<void> {
    for (const id of work.products ?? []) {
      if (id) {
        pending.products.add(id)
      }
    }
    for (const id of work.stock ?? []) {
      if (id) {
        pending.stock.add(id)
      }
    }
    if (work.reference) {
      pending.reference = true
    }
    if (!hasPending()) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      waiters.push({ resolve, reject })
      scheduleTimer()
    })
  }

  async function runSweep({ force = false } = {}): Promise<SweepResult | { skipped: true; running: string }> {
    const id = crypto.randomUUID(),
      at = Date.now()
    const claim = await sink.claimSweep({ id, force, staleMs: STALE_SWEEP_MS })
    if (!claim.claimed) {
      return { skipped: true, running: claim.running }
    }
    const seq = await sink.seq()
    const mine = async () => (await sink.readState("sweep-running"))?.id === id
    const heartbeat = (after: string | null) => sink.writeState("sweep-running", { id, after, at: Date.now() })
    let after = "",
      products = 0,
      drifted = 0
    let examples: Array<string> = []
    try {
      const refRows = await projectReference()
      const sweepReadOpts: Omit<ReadProductsOptions, "container"> = {
        locales: refRows
          .filter((r): r is { kind: "locale"; id: string; doc: Locale } => r.kind === "locale")
          .map(r => r.doc),
        regions: refRows.filter(r => r.kind === "region").map(r => ({ id: r.doc.id, currency_code: r.doc.currency })),
      }
      for (;;) {
        const data = await rows<{ id: string }>(query, {
          entity: "product",
          fields: ["id"],
          filters: { id: { $gt: after } },
          pagination: { take: PAGE, order: { id: "ASC" } },
        })
        const last = data.at(-1)
        if (!last) {
          break
        }
        if (!(await mine())) {
          throw new Error(`medusa-edge: sweep ${id} was replaced by another`)
        }
        const r = await projectProducts(
          data.map(p => p.id),
          sweepReadOpts,
        )
        after = last.id
        products += data.length
        drifted += r.changed.length + r.removed.length
        examples = [...examples, ...r.changed, ...r.removed].slice(0, 10)
        await heartbeat(after)
      }
      let last = ""
      for (;;) {
        const ids = await sink.notSeenSince(seq)
        if (!ids.length || ids[0] === last) {
          break
        }
        if (!(await mine())) {
          throw new Error(`medusa-edge: sweep ${id} was replaced by another`)
        }
        const batch = ids.slice(0, CLEANUP_BATCH)
        last = batch[0]
        const { removed } = await projectProducts(batch, sweepReadOpts)
        drifted += removed.length
        examples = [...examples, ...removed].slice(0, 10)
        await heartbeat(after)
      }
      const result: SweepResult = {
        id,
        at: new Date(at).toISOString(),
        ms: Date.now() - at,
        products,
        drifted,
        examples,
      }
      await sink.batch([
        { op: "writeState", key: "sweep", value: result },
        { op: "writeState", key: "sweep-running", value: { id, after: null, at: Date.now() } },
      ])
      if (drifted) {
        logger.warn(
          `medusa-edge: ${drifted} of ${products} products in the catalog's copy were out of date, among them ${examples.join(", ")}`,
        )
      }
      return result
    } catch (error) {
      if (await mine().catch(() => false)) {
        await heartbeat(null).catch(() => {})
      }
      throw error
    }
  }

  function sweep(opts: { force?: boolean } = {}): Promise<SweepResult | { skipped: true; running: string }> {
    if (opts.force && activeSweep) {
      return activeSweep
    }
    const p = runSweep(opts).finally(() => {
      if (activeSweep === p) {
        activeSweep = undefined
      }
    })
    activeSweep = p
    return p
  }

  return {
    schedule,
    sweep,
    projectProducts,
    projectStock,
    projectReference,
    lastSweep: () => sink.readState("sweep"),
    idle: () => running,
  }
}

export type Replicator = ReturnType<typeof createReplicator>
