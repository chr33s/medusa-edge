import { createRequire } from "node:module"
import type { ProductDoc, ProductRecord, ReferenceRow, StockRow, Locale } from "../types.ts"

export interface GraphQuery {
  entity: string
  fields: Array<string>
  filters?: Filters
  pagination?: { take?: number; skip?: number; order?: Record<string, "ASC" | "DESC"> }
  context?: { variants: { calculated_price: object } }
  withDeleted?: boolean
}
export type FilterValue = string | number | boolean | Date | null | Array<FilterValue> | Filters
export interface Filters {
  [field: string]: FilterValue
}
export interface Query {
  graph(q: GraphQuery): Promise<{ data: Array<unknown> }>
}
export interface ContainerLike {
  resolve(name: "query"): Query
}
export interface RegionPriceInfo {
  id: string
  currency_code: string
}
export interface ReadProductsOptions {
  locales?: Array<Locale>
  regions?: Array<RegionPriceInfo>
  container?: ContainerLike
}

export async function rows<T>(query: Query, q: GraphQuery): Promise<Array<T>> {
  const { data } = await query.graph(q)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Medusa Query returns the requested fields
  return data as Array<T>
}

interface Id {
  id: string
}
type Ids = Array<Id | null | undefined> | null | undefined
interface OptionValueRow {
  id: string
  value: string
  rank?: number | null
}
interface OptionRow {
  id: string
  title: string
  values?: Array<OptionValueRow> | null
}
interface VariantRow {
  id: string
  title: string
  sku?: string | null
  variant_rank?: number | null
  manage_inventory?: boolean | null
  allow_backorder?: boolean | null
  options?: Array<{ id: string; option_id: string; value: string }> | null
}
interface ProductRow {
  id: string
  handle: string
  title: string
  subtitle?: string | null
  description?: string | null
  thumbnail?: string | null
  collection_id?: string | null
  created_at: string | Date
  images?: Array<{ url: string; rank?: number | null }> | null
  options?: Array<OptionRow> | null
  variants?: Array<VariantRow> | null
  sales_channels?: Ids
  categories?: Array<{ id: string; name?: string | null; mpath?: string | null } | null> | null
  tags?: Array<{ id: string; value: string } | null> | null
  type?: { id: string; value: string } | null
  collection?: { id: string; title: string } | null
}
interface PricedProductRow {
  id: string
  variants?: Array<{
    id: string
    calculated_price?: { calculated_amount?: number | null; original_amount?: number | null } | null
  }> | null
}
interface RegionRow {
  id: string
  name: string
  currency_code: string
  countries?: Array<{ iso_2: string; display_name: string }> | null
}
interface CollectionRow {
  id: string
  handle: string
  title: string
}
interface CategoryRow {
  id: string
  handle: string
  name: string
  description?: string | null
  parent_category_id?: string | null
  rank: number
  mpath?: string | null
}
interface KeyRow {
  token: string
  revoked_at?: string | Date | null
  sales_channels?: Ids
}
interface StoreRow {
  supported_locales?: Array<{ locale_code: string; locale?: { name?: string | null } | null }> | null
}
interface StockVariantRow {
  id: string
  manage_inventory?: boolean | null
  allow_backorder?: boolean | null
  product?: { status?: string | null; sales_channels?: Ids } | null
}

interface MedusaUtils {
  QueryContext: (o: { region_id: string; currency_code: string }) => object
  getVariantAvailability: (
    query: Query,
    o: { variant_ids: Array<string>; sales_channel_id: string },
  ) => Promise<Record<string, { availability?: number } | undefined>>
  applyTranslations?: (o: { localeCode: string; objects: Array<object>; container: ContainerLike }) => Promise<void>
}
const require = createRequire(import.meta.url)
let cachedUtils: MedusaUtils | undefined
function utils(): MedusaUtils {
  if (!cachedUtils) {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- CommonJS module typed by MedusaUtils
    const mod: MedusaUtils = require("@medusajs/framework/utils")
    cachedUtils = mod
  }
  return cachedUtils
}

const REGION_CONCURRENCY = 4
async function mapConcurrent<T, R>(items: Array<T>, limit: number, fn: (item: T) => Promise<R>): Promise<Array<R>> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

const present = <T>(values: Array<T | null | undefined | ""> | null | undefined): Array<T> =>
  [...new Set(values ?? [])].filter((v): v is T => Boolean(v))
const ids = (list: Ids) => present(list?.map(r => r?.id))
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byCode = (a: { code: string }, b: { code: string }) => byString(a.code, b.code)
const byRank =
  <T>(rank: (x: T) => number | null | undefined, then: (x: T) => string) =>
  (a: T, b: T) =>
    (rank(a) ?? 0) - (rank(b) ?? 0) || byString(then(a), then(b))

export const PRODUCT_FIELDS = [
  "id",
  "handle",
  "title",
  "subtitle",
  "description",
  "thumbnail",
  "status",
  "collection_id",
  "created_at",
  "images.url",
  "images.rank",
  "options.id",
  "options.title",
  "options.values.id",
  "options.values.value",
  "options.values.rank",
  "variants.id",
  "variants.title",
  "variants.sku",
  "variants.variant_rank",
  "variants.manage_inventory",
  "variants.allow_backorder",
  "variants.options.id",
  "variants.options.option_id",
  "variants.options.value",
  "sales_channels.id",
  "categories.id",
  "categories.name",
  "categories.mpath",
  "tags.id",
  "tags.value",
  "type.id",
  "type.value",
  "collection.id",
  "collection.title",
]

export async function readLocales(query: Query): Promise<Array<Locale>> {
  try {
    const [store] = await rows<StoreRow>(query, {
      entity: "store",
      fields: ["supported_locales.locale_code", "supported_locales.locale.name"],
      pagination: { take: 1 },
    })
    return (store?.supported_locales ?? [])
      .map(l => ({ code: l.locale_code, name: l.locale?.name ?? l.locale_code }))
      .sort(byCode)
  } catch (error) {
    // Only a Medusa whose store has no locales is a shop without them: any other failure would take the translations away.
    if (error instanceof Error && /supported_locales/i.test(error.message)) {
      return []
    }
    throw error
  }
}

const VISIBLE = { is_active: true, is_internal: false }
/** The categories of these products that the storefront may see: active, not internal, and so is each one above them. */
async function visibleCategories(query: Query, products: Array<ProductRow>): Promise<Set<string>> {
  const paths = new Map<string, Array<string>>()
  for (const c of products.flatMap(p => p.categories ?? [])) {
    if (c) {
      paths.set(c.id, present([...(c.mpath ?? "").split("."), c.id]))
    }
  }
  const all = [...new Set([...paths.values()].flat())]
  if (!all.length) {
    return new Set()
  }
  const shown = new Set(
    (await rows<Id>(query, { entity: "product_category", fields: ["id"], filters: { id: all, ...VISIBLE } })).map(
      c => c.id,
    ),
  )
  return new Set([...paths].flatMap(([id, path]) => (path.every(x => shown.has(x)) ? [id] : [])))
}
async function translate(query: Query, locale: string, objects: Array<object>, container?: ContainerLike) {
  await utils().applyTranslations?.({ localeCode: locale, objects, container: container ?? { resolve: () => query } })
}
async function inEach<T extends Id>(
  query: Query,
  locales: Array<Locale>,
  list: Array<T>,
  container?: ContainerLike,
): Promise<Array<[string, Map<string, T>]>> {
  return Promise.all(
    locales.map(async ({ code }): Promise<[string, Map<string, T>]> => {
      const copy = structuredClone(list)
      await translate(query, code, copy, container)
      return [code, new Map(copy.map(r => [r.id, r]))]
    }),
  )
}

export async function readProducts(
  query: Query,
  productIds: Array<string>,
  options: ReadProductsOptions = {},
): Promise<Array<ProductRecord>> {
  const { QueryContext } = utils()
  const products = await rows<ProductRow>(query, {
    entity: "product",
    fields: PRODUCT_FIELDS,
    filters: { id: productIds, status: "published" },
  })
  if (!products.length) {
    return []
  }
  const [locales, visible, rawRegions] = await Promise.all([
    options.locales ? Promise.resolve(options.locales) : readLocales(query),
    visibleCategories(query, products),
    options.regions
      ? Promise.resolve(options.regions)
      : rows<RegionPriceInfo>(query, { entity: "region", fields: ["id", "currency_code"] }),
  ])
  const regions = [...rawRegions].sort((a, b) => byString(a.id, b.id))
  const idsToPrice = products.map(p => p.id)
  const [translated, pricedByRegion] = await Promise.all([
    inEach(query, locales, products, options.container),
    mapConcurrent(regions, REGION_CONCURRENCY, async region => ({
      region,
      priced: await rows<PricedProductRow>(query, {
        entity: "product",
        fields: [
          "id",
          "variants.id",
          "variants.calculated_price.calculated_amount",
          "variants.calculated_price.original_amount",
        ],
        filters: { id: idsToPrice },
        context: {
          variants: { calculated_price: QueryContext({ region_id: region.id, currency_code: region.currency_code }) },
        },
      }),
    })),
  ])
  const prices = new Map<string, ProductRecord["prices"]>(products.map(p => [p.id, []]))
  for (const { region, priced } of pricedByRegion) {
    for (const product of priced) {
      const variants = (product.variants ?? [])
        .flatMap((v): Array<[string, [number, number]]> => {
          const amount = v.calculated_price?.calculated_amount,
            original = v.calculated_price?.original_amount
          return typeof amount === "number" ? [[v.id, [amount, original ?? amount]]] : []
        })
        .sort(([a], [b]) => byString(a, b))
      const cheapest = variants.reduce<[string, [number, number]] | undefined>(
        (a, b) => (!a || b[1][0] < a[1][0] ? b : a),
        undefined,
      )
      if (!cheapest) {
        continue
      }
      const [amount, original] = cheapest[1]
      prices.get(product.id)?.push({
        region_id: region.id,
        currency: region.currency_code,
        amount,
        original,
        variants: Object.fromEntries(variants),
      })
    }
  }
  const optionValues = (x: ProductRow) => (x.options ?? []).flatMap(o => (o.values ?? []).map(v => v.value))
  return products.map(p => {
    const doc = docOf(p)
    const docJson = JSON.stringify(doc)
    const translations: Record<string, ProductDoc> = {}
    const all = [p]
    for (const [code, of] of translated) {
      const row = of.get(p.id)
      if (!row) {
        continue
      }
      all.push(row)
      const t = docOf(row)
      if (JSON.stringify(t) !== docJson) {
        translations[code] = t
      }
    }
    return {
      doc,
      translations,
      thumbnail: p.thumbnail || null,
      collection_id: p.collection_id || null,
      created_at: new Date(p.created_at).toISOString(),
      channels: ids(p.sales_channels).sort(),
      categories: ids(p.categories)
        .filter(id => visible.has(id))
        .sort(),
      tags: present(p.tags?.map(t => t?.value)).sort(),
      values: present(optionValues(p)).sort(),
      words: present(
        all.flatMap(x => [
          x.subtitle,
          x.type?.value,
          x.collection?.title,
          ...(x.categories ?? []).map(c => (c && visible.has(c.id) ? c.name : undefined)),
          ...(x.tags ?? []).map(t => t?.value),
          ...optionValues(x),
          ...(x.variants ?? []).flatMap(v => [v.sku, v.title]),
          ...(x === p ? [] : [x.title, x.description]),
        ]),
      )
        .sort()
        .join(" "),
      prices: prices.get(p.id) ?? [],
    }
  })
}

function docOf(p: ProductRow): ProductDoc {
  const valueById = new Map<string, string>()
  for (const opt of p.options ?? []) {
    for (const v of opt.values ?? []) {
      valueById.set(v.id, v.value)
    }
  }
  return {
    id: p.id,
    handle: p.handle,
    title: p.title,
    subtitle: p.subtitle || null,
    description: p.description || null,
    images: present(
      [...(p.images ?? [])]
        .sort(
          byRank(
            i => i.rank,
            i => i.url,
          ),
        )
        .map(i => i.url),
    ),
    options: (p.options ?? [])
      .map(o => ({
        id: o.id,
        title: o.title,
        values: present(
          [...(o.values ?? [])]
            .sort(
              byRank(
                v => v.rank,
                v => v.id,
              ),
            )
            .map(v => v.value),
        ),
      }))
      .sort((a, b) => byString(a.id, b.id)),
    variants: [...(p.variants ?? [])]
      .sort(
        byRank(
          v => v.variant_rank,
          v => v.id,
        ),
      )
      .map(v => ({
        id: v.id,
        title: v.title,
        sku: v.sku || null,
        tracked: Boolean(v.manage_inventory) && !v.allow_backorder,
        options: Object.fromEntries(
          (v.options ?? [])
            .map((o): [string, string] => [o.option_id, valueById.get(o.id) ?? o.value])
            .sort(([a], [b]) => byString(a, b)),
        ),
      })),
  }
}

export async function readStock(query: Query, variantIds: Array<string>): Promise<Array<StockRow>> {
  const { getVariantAvailability } = utils()
  const variants = await rows<StockVariantRow>(query, {
    entity: "variant",
    fields: ["id", "manage_inventory", "allow_backorder", "product.status", "product.sales_channels.id"],
    filters: { id: variantIds },
  })
  const byChannel = new Map<string, Array<string>>()
  for (const v of variants) {
    if (!v.manage_inventory || v.allow_backorder || (v.product?.status && v.product.status !== "published")) {
      continue
    }
    for (const c of ids(v.product?.sales_channels)) {
      let list = byChannel.get(c)
      if (!list) {
        byChannel.set(c, (list = []))
      }
      list.push(v.id)
    }
  }
  const perChannel = await Promise.all(
    [...byChannel].map(async ([channel_id, variant_ids]): Promise<Array<StockRow>> => {
      const found = await getVariantAvailability(query, { variant_ids, sales_channel_id: channel_id })
      return variant_ids.map(variant_id => ({
        variant_id,
        channel_id,
        available: found[variant_id]?.availability ?? 0,
      }))
    }),
  )
  return perChannel.flat()
}

function translationsOf<T extends Id, D extends Record<string, string | null>>(
  of: Array<[string, Map<string, T>]>,
  id: string,
  doc: D,
  pick: (r: T) => D,
) {
  const t: Record<string, D> = {}
  for (const [code, list] of of) {
    const row = list.get(id)
    if (!row) {
      continue
    }
    const x = pick(row)
    if (Object.keys(x).some(k => x[k] !== doc[k])) {
      t[code] = x
    }
  }
  return Object.keys(t).length ? { translations: t } : {}
}

export async function readReference(
  query: Query,
  { container }: { container?: ContainerLike } = {},
): Promise<Array<ReferenceRow>> {
  const [regions, collections, categories, keys, locales] = await Promise.all([
    rows<RegionRow>(query, {
      entity: "region",
      fields: ["id", "name", "currency_code", "countries.iso_2", "countries.display_name"],
    }),
    rows<CollectionRow>(query, { entity: "product_collection", fields: ["id", "handle", "title"] }),
    rows<CategoryRow>(query, {
      entity: "product_category",
      fields: ["id", "handle", "name", "description", "parent_category_id", "rank", "mpath"],
      filters: VISIBLE,
    }),
    rows<KeyRow>(query, {
      entity: "api_key",
      fields: ["token", "revoked_at", "sales_channels.id"],
      filters: { type: "publishable" },
    }),
    readLocales(query),
  ])
  const [collectionsIn, categoriesIn] = await Promise.all([
    inEach(query, locales, collections, container),
    inEach(query, locales, categories, container),
  ])
  const visible = new Set(categories.map(c => c.id))
  return [
    ...regions.map((r): ReferenceRow => ({
      kind: "region",
      id: r.id,
      doc: {
        id: r.id,
        name: r.name,
        currency: r.currency_code,
        countries: (r.countries ?? []).map(c => ({ code: c.iso_2, name: c.display_name })).sort(byCode),
      },
    })),
    ...collections.map((c): ReferenceRow => {
      const doc = { id: c.id, handle: c.handle, title: c.title }
      return {
        kind: "collection",
        id: c.id,
        doc: { ...doc, ...translationsOf(collectionsIn, c.id, { title: c.title }, r => ({ title: r.title })) },
      }
    }),
    ...categories
      .map(c => {
        const path = (c.mpath ?? "").split(".").filter(Boolean)
        return { ...c, path: path.length ? path : [c.id] }
      })
      .filter(c => c.path.every(id => visible.has(id)))
      .map((c): ReferenceRow => {
        const doc = {
          id: c.id,
          handle: c.handle,
          title: c.name,
          description: c.description || null,
          parent_id: c.parent_category_id ?? null,
          rank: c.rank,
          path: c.path,
        }
        const translations = translationsOf(
          categoriesIn,
          c.id,
          { title: doc.title, description: doc.description },
          r => ({
            title: r.name,
            description: r.description || null,
          }),
        )
        return { kind: "category", id: c.id, doc: { ...doc, ...translations } }
      }),
    ...keys
      .filter(k => !k.revoked_at || new Date(k.revoked_at) > new Date())
      .map((k): ReferenceRow => ({ kind: "key", id: k.token, doc: { channels: ids(k.sales_channels).sort() } })),
    ...locales.map((l): ReferenceRow => ({ kind: "locale", id: l.code, doc: l })),
  ]
}
