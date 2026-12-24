import { createRequire } from "node:module"
import { remoteSink, localSink } from "./sink.ts"
import type { Sink } from "./sink.ts"
import { createReplicator } from "./replicate.ts"
import type { Logger, Replicator } from "./replicate.ts"
import { workFor, EVENTS } from "./events.ts"
import { rows } from "./source.ts"
import type { Query } from "./source.ts"

export { EVENTS }

const NAME = /(^|[/\\])medusa-edge[/\\]?$/

interface MedusaFrameworkUtils {
  ContainerRegistrationKeys?: { CONFIG_MODULE: "configModule"; LOGGER: "logger"; QUERY: "query" }
  Modules?: { EVENT_BUS: "event_bus" }
  MedusaError?: {
    new (type: string, message: string): Error
    Types: { NOT_ALLOWED: string }
  }
}
const require = createRequire(import.meta.url)
let frameworkUtils: MedusaFrameworkUtils | undefined
function medusaUtils(): MedusaFrameworkUtils {
  if (!frameworkUtils) {
    try {
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- optional peer dependency
      const mod: MedusaFrameworkUtils = require("@medusajs/framework/utils")
      frameworkUtils = mod
    } catch {
      frameworkUtils = {}
    }
  }
  return frameworkUtils
}
const keyOf = () => ({
  configModule: medusaUtils().ContainerRegistrationKeys?.CONFIG_MODULE ?? "configModule",
  logger: medusaUtils().ContainerRegistrationKeys?.LOGGER ?? "logger",
  query: medusaUtils().ContainerRegistrationKeys?.QUERY ?? "query",
  eventBus: medusaUtils().Modules?.EVENT_BUS ?? "event_bus",
})

export interface Options {
  url?: string
  secret?: string
  /** The Worker's ingest path, when it isn't the default (the Worker's `ingest` option) */
  ingest?: string
  db?: () => D1Database | undefined
  debounceMs?: number
}
export interface Services {
  configModule: { plugins?: Array<string | { resolve?: string; options?: Options }> }
  logger: Logger
  query: Query
  event_bus: { emit(events: Array<{ name: string; data: object }>): Promise<void> }
}
export interface Container {
  resolve<K extends keyof Services>(name: K): Services[K]
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
interface Response {
  status(code: number): Response
  json(body: unknown): void
}

export function optionsOf(container: Container): Options {
  let config: Services["configModule"] | undefined
  try {
    config = container.resolve(keyOf().configModule)
  } catch {
    // Fallback to environment variables outside Medusa.
  }
  const entry = (config?.plugins ?? []).find(p => NAME.test(typeof p === "string" ? p : (p?.resolve ?? "")))
  const o: Options = typeof entry === "object" ? (entry.options ?? {}) : {}
  return {
    ...o,
    url: o.url ?? process.env.MEDUSA_EDGE_URL,
    secret: o.secret ?? process.env.MEDUSA_EDGE_SECRET,
    ingest: (o.ingest ?? process.env.MEDUSA_EDGE_INGEST) || undefined,
  }
}

let byContainer = new WeakMap<Container, { key: string; replicator: Replicator; sink: Sink }>()
let warned = false

const logger = (container: Container): Logger => {
  try {
    return container.resolve(keyOf().logger)
  } catch {
    return console
  }
}

export function replicatorOf(container: Container) {
  const o = optionsOf(container),
    hasDb = typeof o.db === "function" && Boolean(o.db())
  const key = hasDb ? "db" : o.url && o.secret ? `${o.url}\n${o.secret}\n${o.ingest ?? ""}` : ""
  if (!key) {
    if (!warned) {
      warned = true
      logger(container).warn(
        "medusa-edge: no MEDUSA_EDGE_URL and MEDUSA_EDGE_SECRET (or plugin options): the catalog isn't projected",
      )
    }
    return undefined
  }
  let current = byContainer.get(container)
  if (current?.key !== key) {
    const sink =
      hasDb && o.db ? localSink(o.db) : remoteSink({ url: o.url ?? "", secret: o.secret ?? "", ingest: o.ingest })
    current = {
      key,
      sink,
      replicator: createReplicator({
        sink,
        query: container.resolve(keyOf().query),
        container,
        logger: logger(container),
        debounceMs: o.debounceMs,
      }),
    }
    byContainer.set(container, current)
  }
  return current
}

export async function onEvent({ event, container }: { event: { name: string; data: unknown }; container: Container }) {
  const r = replicatorOf(container)
  if (!r) {
    return
  }
  const work = await workFor(event, container.resolve(keyOf().query), r.sink)
  if (work.sweep) {
    r.replicator
      .sweep({ force: true })
      .catch((error: unknown) =>
        logger(container).error(`medusa-edge: sweep after ${event.name} failed: ${messageOf(error)}`),
      )
    return
  }
  await r.replicator.schedule(work)
}

export async function sweepJob(container: Container) {
  const r = replicatorOf(container)
  if (!r) {
    return
  }
  const result = await r.replicator.sweep()
  if ("skipped" in result) {
    logger(container).info(`medusa-edge: sweep ${result.running} is still running elsewhere`)
  }
}

/** Publishable keys change without an event (Medusa emits none for api keys), so reference data is read again every minute. */
export async function referenceJob(container: Container) {
  await replicatorOf(container)?.replicator.schedule({ reference: true })
}

const LOOK_BACK_MS = 2 * 5 * 60_000
const MAX_LOOK_BACK_MS = 24 * 60 * 60_000
export async function priceListJob(container: Container, { scheduledFor = new Date() }: { scheduledFor?: Date } = {}) {
  const r = replicatorOf(container)
  if (!r) {
    return
  }
  const now = scheduledFor.getTime()
  const persisted = await r.sink.readState("price-list-checked")
  const lastChecked = typeof persisted === "number" ? persisted : undefined
  const since = new Date(
    Math.max(now - MAX_LOOK_BACK_MS, Math.min(lastChecked ?? now - LOOK_BACK_MS, now - LOOK_BACK_MS)),
  )
  const crossed = { $gt: since, $lte: scheduledFor }
  const data = await rows<{ id: string }>(container.resolve(keyOf().query), {
    entity: "price_list",
    fields: ["id"],
    filters: { status: "active", $or: [{ starts_at: crossed }, { ends_at: crossed }] },
  })
  if (data.length) {
    await container.resolve(keyOf().eventBus).emit(data.map(({ id }) => ({ name: "price-list.updated", data: { id } })))
  }
  await r.sink.writeState("price-list-checked", now)
}

export async function getRoute(req: { scope: Container }, res: Response) {
  const r = replicatorOf(req.scope)
  res.json({ enabled: !!r, last_sweep: r ? ((await r.replicator.lastSweep()) ?? null) : null })
}

export async function postRoute(req: { scope: Container; query?: { wait?: string | Array<string> } }, res: Response) {
  const r = replicatorOf(req.scope)
  if (!r) {
    const MedusaError = medusaUtils().MedusaError
    const msg = "medusa-edge isn't configured: MEDUSA_EDGE_URL and MEDUSA_EDGE_SECRET"
    if (MedusaError) {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, msg)
    }
    return void res.status(400).json({ type: "not_allowed", message: msg })
  }
  const run = r.replicator.sweep({ force: true })
  if (req.query?.wait === "true") {
    return void res.json(await run)
  }
  run.catch((error: unknown) => logger(req.scope).error(`medusa-edge: sweep failed: ${messageOf(error)}`))
  res.status(202).json({ started: true })
}

export const reset = () => {
  byContainer = new WeakMap()
  warned = false
}
