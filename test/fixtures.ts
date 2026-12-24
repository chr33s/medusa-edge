import { createCatalogWorker } from "../src/worker.ts"
import { d1 } from "./d1.ts"
import type { Query } from "../src/plugin/source.ts"
import type { Options } from "../src/plugin/index.ts"

export const SECRET = "x".repeat(40)
export const KEY = "pk_test"

export interface ListBody {
  products: Array<{ id: string; handle: string; title: string }>
  more: boolean
}

const product = (
  id: string,
  o: { handle?: string; title?: string; status?: string; collection_id?: string; price?: number } = {},
) => ({
  id,
  handle: o.handle ?? id,
  title: o.title ?? id,
  subtitle: null,
  description: null,
  thumbnail: null,
  status: o.status ?? "published",
  collection_id: o.collection_id ?? null,
  created_at: "2026-01-01T00:00:00.000Z",
  images: [],
  options: [],
  tags: [],
  type: null,
  collection: null,
  variants: [
    {
      id: `${id}_v`,
      title: "One",
      sku: null,
      variant_rank: 0,
      manage_inventory: false,
      allow_backorder: false,
      options: [],
      price: o.price ?? 10,
    },
  ],
  sales_channels: [{ id: "sc_1" }],
  categories: [] as Array<{ id: string; name?: string | null; mpath?: string | null }>,
})
type FakeProduct = ReturnType<typeof product>

export function fakeMedusa() {
  const store = {
    products: new Map<string, FakeProduct>(),
    regions: [
      { id: "reg_eu", name: "Europe", currency_code: "eur", countries: [{ iso_2: "dk", display_name: "Denmark" }] },
    ],
    keys: [{ token: KEY, revoked_at: null, sales_channels: [{ id: "sc_1" }] }],
    collections: [{ id: "pcol_1", handle: "summer", title: "Summer" }],
    categories: [] as Array<{
      id: string
      handle: string
      name: string
      description: string | null
      parent_category_id: string | null
      rank: number
      mpath: string | null
    }>,
    /** Categories that are internal or inactive */
    hidden: new Set<string>(),
    reads: [] as Array<Array<string>>,
  }
  const query = {
    async graph(q: any): Promise<{ data: Array<unknown> }> {
      const { entity, filters = {}, context, pagination } = q
      if (entity === "product") {
        let rows = [...store.products.values()]
        if (filters.id?.$gt !== undefined) {
          rows = rows
            .filter(p => p.id > filters.id.$gt)
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .slice(0, pagination?.take ?? 100)
        } else if (filters.id) {
          const ids = new Set([filters.id].flat())
          rows = rows.filter(p => ids.has(p.id))
        }
        if (filters.status) {
          rows = rows.filter(p => p.status === filters.status)
        }
        if (filters.collection_id) {
          rows = rows.filter(p => [filters.collection_id].flat().includes(p.collection_id))
        }
        if (!context && filters.status) {
          store.reads.push(rows.map(p => p.id))
        }
        if (context) {
          return {
            data: rows.map(p => ({
              id: p.id,
              variants: p.variants.map(v => ({
                id: v.id,
                calculated_price: { calculated_amount: v.price, original_amount: v.price },
              })),
            })),
          }
        }
        return { data: structuredClone(rows) }
      }
      if (entity === "region") {
        return { data: structuredClone(store.regions) }
      }
      if (entity === "store") {
        return { data: [{ supported_locales: [] }] }
      }
      if (entity === "product_collection") {
        return { data: structuredClone(store.collections) }
      }
      if (entity === "product_category") {
        const only = filters.id ? new Set([filters.id].flat()) : undefined
        return {
          data: structuredClone(store.categories.filter(c => (!only || only.has(c.id)) && !store.hidden.has(c.id))),
        }
      }
      if (entity === "api_key") {
        return { data: structuredClone(store.keys) }
      }
      if (entity === "variant") {
        return {
          data: [...store.products.values()].flatMap(p =>
            p.variants
              .filter(v => [filters.id].flat().includes(v.id))
              .map(v => ({ ...v, product: { status: p.status, sales_channels: p.sales_channels } })),
          ),
        }
      }
      if (entity === "product_variant") {
        return {
          data: [...store.products.values()].flatMap(p =>
            p.variants.filter(v => [filters.id].flat().includes(v.id)).map(() => ({ product_id: p.id })),
          ),
        }
      }
      if (entity === "price_list") {
        return { data: [] }
      }
      throw new Error(`fake query: no ${entity}`)
    },
  }
  return { store, query: query satisfies Query, product }
}

export function worker({
  secret = SECRET,
  cors = "https://shop.example",
  ingest = undefined as string | undefined,
} = {}) {
  const db = d1(),
    env = { CATALOG: db, MEDUSA_EDGE_SECRET: secret, STORE_CORS: cors },
    w = createCatalogWorker({ ingest })
  const kept: Array<Promise<unknown>> = []
  const waitUntil = (p: Promise<unknown>) => {
    kept.push(p)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the Worker uses waitUntil only
  const ctx = { waitUntil, passThroughOnException() {}, props: {} } as ExecutionContext
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await w.fetch(new Request(input, init), env, ctx)
    await Promise.all(kept.splice(0))
    return res
  }
  const read = (path: string, headers: Record<string, string> = { "x-publishable-api-key": KEY }) =>
    fetch(`https://catalog.example${path}`, { headers })
  return { db, env, fetch, read }
}

export const container = (query: Query, options: Options) => ({
  resolve(name: string): any {
    if (name === "query") {
      return query
    }
    if (name === "configModule") {
      return { plugins: [{ resolve: "medusa-edge", options }] }
    }
    if (name === "logger") {
      return { info() {}, warn() {}, error() {} }
    }
    if (name === "event_bus") {
      return { emit: async () => {} }
    }
    throw new Error(`no ${name}`)
  },
})
