import { stored } from "./json.ts"
import type { ProductDoc, Region, Collection, Category, Card, PricedVariant, Locale, ReferenceRow } from "./types.ts"

export type Sort = "new" | "price" | "-price" | "title" | "-title" | "relevance"
export type Filters = {
  values?: Array<string>
  tags?: Array<string>
  categories?: Array<string>
  min?: number
  max?: number
  sale?: boolean
}
export type ListQuery = {
  collection?: string
  category?: string
  q?: string
  sort?: Sort
  page?: number
  size?: number
  filters?: Filters
}
export type Facet = { value: string; count: number }
export type Facets = {
  categories: Array<Facet>
  tags: Array<Facet>
  values: Array<Facet>
  price: { min: number; max: number } | null
}
export type Reference = {
  regions: Array<Region>
  collections: Array<Collection>
  categories: Array<Category>
  locales: Array<Locale>
  channels: string
  /** Whether the publishable key is one the catalog knows. */
  known: boolean
}
export type CatalogProduct = Omit<ProductDoc, "variants"> & { currency: string; variants: Array<PricedVariant> }

const TITLE = "coalesce(t.doc ->> '$.title', p.title)"
const orderFor = (sort: Sort, translated: boolean): string => {
  const title = translated ? TITLE : "p.title"
  switch (sort) {
    case "new":
      return "p.created_at DESC, p.id"
    case "price":
      return "pr.amount IS NULL, pr.amount, p.id"
    case "-price":
      return "pr.amount IS NULL, pr.amount DESC, p.id"
    case "title":
      return `${title} COLLATE NOCASE, p.id`
    case "-title":
      return `${title} COLLATE NOCASE DESC, p.id`
    case "relevance":
      return "bm25(product_fts, 0, 10, 4, 1), p.id"
    default:
      return "p.created_at DESC, p.id"
  }
}
const IN_CHANNEL =
  "EXISTS (SELECT 1 FROM membership m JOIN json_each(?1) c ON c.value = m.group_id WHERE m.kind = 'channel' AND m.product_id = p.id)"
const FACETS = 30
const MAX_QUERY_LEN = 200
const MAX_FILTER_VALUES = 50
const MAX_PAGE = 1000
const MAX_SIZE = 100

export function ftsQuery(q: string) {
  const words =
    q
      .slice(0, MAX_QUERY_LEN)
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]+/gu)
      ?.slice(0, 8) ?? []
  return words.map((w, i) => `"${w}"${i === words.length - 1 && w.length >= 2 ? "*" : ""}`).join(" ")
}

const collectionIn = ({ translations, ...c }: Collection, locale: string | undefined): Collection => ({
  ...c,
  ...(locale ? translations?.[locale] : undefined),
})
const categoryIn = ({ translations, ...c }: Category, locale: string | undefined): Category => ({
  ...c,
  ...(locale ? translations?.[locale] : undefined),
})

/** Reads through a session of its own, or through the one given: what it reads is then no older than what that session has read. */
export function catalog(
  db: D1Database | D1DatabaseSession,
  { key, locale, reference: preloaded }: { key: string; locale?: string; reference?: Reference },
) {
  const session = "withSession" in db ? db.withSession("first-unconstrained") : db
  let reference: Promise<Reference> | undefined = preloaded ? Promise.resolve(preloaded) : undefined
  const served: { region?: string; primary?: boolean } = {}
  const load = (): Promise<Reference> =>
    (reference ??= (async () => {
      const { results, meta } = await session
        .prepare("SELECT kind, doc FROM reference WHERE kind <> 'key' OR id = ?")
        .bind(key)
        .all<{ kind: string; doc: string }>()
      Object.assign(served, { region: meta.served_by_region, primary: meta.served_by_primary })
      const of = <T>(kind: ReferenceRow["kind"]) => results.filter(r => r.kind === kind).map(r => stored<T>(r.doc))
      const locales = of<Locale>("locale"),
        here = locales.some(l => l.code === locale) ? locale : undefined,
        keys = of<{ channels: Array<string> }>("key")
      return {
        regions: of<Region>("region"),
        collections: of<Collection>("collection").map(c => collectionIn(c, here)),
        categories: of<Category>("category")
          .map(c => categoryIn(c, here))
          .sort((a, b) => a.rank - b.rank),
        locales,
        channels: JSON.stringify(keys[0]?.channels ?? []),
        known: keys.length > 0,
      }
    })())
  const lang = async () => ((await load()).locales.some(l => l.code === locale) ? (locale ?? "") : "")

  async function where(
    region: Region,
    { collection, category, q, filters = {} }: ListQuery,
    without?: keyof Filters,
    opts?: { translate?: boolean; price?: boolean },
  ) {
    const { channels, collections, categories } = await load(),
      localeCode = await lang(),
      useTranslation = (opts?.translate ?? true) && localeCode !== "",
      usePrice =
        (opts?.price ?? true) ||
        (without !== "min" && filters.min !== undefined) ||
        (without !== "max" && filters.max !== undefined) ||
        Boolean(filters.sale),
      args: Array<unknown> = [channels],
      where = [IN_CHANNEL, "p.doc IS NOT NULL"]
    const arg = (v: unknown) => `?${args.push(v)}`
    let from = "product p"
    if (q !== undefined) {
      const match = ftsQuery(q)
      if (!match) {
        return
      }
      from = "product_fts f JOIN product p ON p.id = f.product_id"
      where.push(`product_fts MATCH ${arg(match)}`)
    }
    const below = (ref: string) => {
      const id = categories.find(c => c.handle === ref || c.id === ref)?.id
      return id ? categories.filter(c => c.path.includes(id)).map(c => c.id) : []
    }
    if (collection) {
      const id = collections.find(c => c.handle === collection || c.id === collection)?.id
      if (id) {
        where.push(`p.collection_id = ${arg(id)}`)
      } else {
        where.push("1 = 0")
      }
    }
    if (category) {
      const ids = below(category)
      if (ids.length) {
        where.push(
          `p.id IN (SELECT product_id FROM membership WHERE kind = 'category' AND group_id IN (SELECT value FROM json_each(${arg(JSON.stringify(ids))})))`,
        )
      } else {
        where.push("1 = 0")
      }
    }
    const any = (kind: string, values: Array<string> | undefined) =>
      values?.length &&
      where.push(
        `p.id IN (SELECT product_id FROM membership WHERE kind = '${kind}' AND group_id IN (SELECT value FROM json_each(${arg(JSON.stringify(values.slice(0, MAX_FILTER_VALUES)))})))`,
      )
    if (without !== "values") {
      any("value", filters.values)
    }
    if (without !== "tags") {
      any("tag", filters.tags)
    }
    if (without !== "categories" && filters.categories?.length) {
      const ids = filters.categories.slice(0, MAX_FILTER_VALUES).flatMap(below)
      if (ids.length) {
        any("category", ids)
      } else {
        where.push("1 = 0")
      }
    }
    if (without !== "min" && filters.min !== undefined) {
      where.push(`pr.amount >= ${arg(filters.min)}`)
    }
    if (without !== "max" && filters.max !== undefined) {
      where.push(`pr.amount <= ${arg(filters.max)}`)
    }
    if (filters.sale) {
      where.push("pr.amount < pr.original")
    }
    const joins = [
      usePrice ? `LEFT JOIN price pr ON pr.product_id = p.id AND pr.region_id = ${arg(region.id)}` : "",
      useTranslation ? `LEFT JOIN product_translation t ON t.product_id = p.id AND t.locale = ${arg(localeCode)}` : "",
    ]
      .filter(Boolean)
      .join(" ")
    return {
      sql: `FROM ${from}${joins ? ` ${joins}` : ""} WHERE ${where.join(" AND ")}`,
      args,
      arg,
      useTranslation,
    }
  }

  return {
    reference: load,
    served,
    async region(country: string): Promise<Region | undefined> {
      const { regions } = await load(),
        code = country.toLowerCase()
      return regions.find(r => r.countries.some(c => c.code === code))
    },

    async list(region: Region, query: ListQuery): Promise<{ products: Array<Card>; more: boolean }> {
      const { sort = query.q === undefined ? "new" : "relevance", page: rawPage = 1, size: rawSize = 24 } = query,
        page = Number.isFinite(rawPage) ? Math.min(MAX_PAGE, Math.max(1, Math.trunc(rawPage))) : 1,
        size = Number.isFinite(rawSize) ? Math.min(MAX_SIZE, Math.max(1, Math.trunc(rawSize))) : 24,
        w = await where(region, query, undefined, { translate: true, price: true })
      if (!w) {
        return { products: [], more: false }
      }
      const effectiveSort: Sort = sort === "relevance" && query.q === undefined ? "new" : sort
      const order = orderFor(effectiveSort, w.useTranslation)
      const title = w.useTranslation ? TITLE : "p.title"
      const { results } = await session
        .prepare(`SELECT p.id, p.handle, ${title} AS title, p.thumbnail, pr.currency, pr.amount, pr.original
        ${w.sql} ORDER BY ${order} LIMIT ${w.arg(size + 1)} OFFSET ${w.arg((page - 1) * size)}`)
        .bind(...w.args)
        .all<Card>()
      return { products: results.slice(0, size), more: results.length > size }
    },

    async facets(region: Region, query: ListQuery): Promise<Facets> {
      const [wCat, wTag, wVal, wPrice] = await Promise.all([
        where(region, query, "categories", { translate: false, price: false }),
        where(region, query, "tags", { translate: false, price: false }),
        where(region, query, "values", { translate: false, price: false }),
        where(region, { ...query, filters: { ...query.filters, min: undefined, max: undefined } }, undefined, {
          translate: false,
          price: true,
        }),
      ])
      if (!wCat || !wTag || !wVal || !wPrice) {
        return { categories: [], tags: [], values: [], price: null }
      }
      const facetStmt = (kind: "category" | "tag" | "value", w: NonNullable<typeof wCat>) =>
        session
          .prepare(`SELECT m.group_id AS value, count(*) AS count FROM membership m
          WHERE m.kind = '${kind}' AND m.product_id IN (SELECT p.id ${w.sql}) GROUP BY m.group_id ORDER BY count DESC, m.group_id LIMIT ${FACETS}`)
          .bind(...w.args)
      const priceStmt = session
        .prepare(`SELECT min(pr.amount) AS min, max(pr.amount) AS max ${wPrice.sql}`)
        .bind(...wPrice.args)
      type FacetBatchRow = { value?: string; count?: number; min?: number | null; max?: number | null }
      const toFacets = (rows: Array<FacetBatchRow>): Array<Facet> =>
        rows.flatMap(r =>
          typeof r.value === "string" && typeof r.count === "number" ? [{ value: r.value, count: r.count }] : [],
        )
      const [catRes, tagRes, valRes, priceRes] = await session.batch<FacetBatchRow>([
        facetStmt("category", wCat),
        facetStmt("tag", wTag),
        facetStmt("value", wVal),
        priceStmt,
      ])
      const r = priceRes.results[0]
      return {
        categories: toFacets(catRes.results),
        tags: toFacets(tagRes.results),
        values: toFacets(valRes.results),
        price: !r || typeof r.min !== "number" || typeof r.max !== "number" ? null : { min: r.min, max: r.max },
      }
    },

    async product(region: Region, handle: string): Promise<CatalogProduct | undefined> {
      const { channels } = await load(),
        localeCode = await lang(),
        useTranslation = localeCode !== "",
        docCol = useTranslation ? "coalesce(t.doc, p.doc)" : "p.doc",
        tJoin = useTranslation ? " LEFT JOIN product_translation t ON t.product_id = p.id AND t.locale = ?4" : "",
        args = useTranslation ? [channels, region.id, handle, localeCode] : [channels, region.id, handle]
      let row: { doc: string; prices: string | null; stock: string } | null
      try {
        row = await session
          .prepare(`SELECT ${docCol} AS doc, pr.variants AS prices,
            (SELECT json_group_object(variant_id, available) FROM (SELECT s.variant_id, max(s.available) AS available FROM variant v
              JOIN stock s ON s.variant_id = v.variant_id
              JOIN membership m ON m.kind = 'channel' AND m.product_id = p.id AND m.group_id = s.channel_id
              JOIN json_each(?1) c ON c.value = s.channel_id
              WHERE v.product_id = p.id GROUP BY s.variant_id)) AS stock
          FROM product p LEFT JOIN price pr ON pr.product_id = p.id AND pr.region_id = ?2${tJoin}
          WHERE p.handle = ?3 AND p.doc IS NOT NULL AND ${IN_CHANNEL}`)
          .bind(...args)
          .first<{ doc: string; prices: string | null; stock: string }>()
      } catch (error) {
        if (!(error instanceof Error && /no such table/i.test(error.message))) {
          throw error
        }
        row = await session
          .prepare(`SELECT ${docCol} AS doc, pr.variants AS prices,
            (SELECT json_group_object(variant_id, available) FROM (SELECT s.variant_id, max(s.available) AS available FROM json_each(p.doc, '$.variants') v
              JOIN stock s ON s.variant_id = v.value ->> 'id'
              JOIN membership m ON m.kind = 'channel' AND m.product_id = p.id AND m.group_id = s.channel_id
              JOIN json_each(?1) c ON c.value = s.channel_id
              GROUP BY s.variant_id)) AS stock
          FROM product p LEFT JOIN price pr ON pr.product_id = p.id AND pr.region_id = ?2${tJoin}
          WHERE p.handle = ?3 AND p.doc IS NOT NULL AND ${IN_CHANNEL}`)
          .bind(...args)
          .first<{ doc: string; prices: string | null; stock: string }>()
      }
      if (!row) {
        return
      }
      const doc = stored<ProductDoc>(row.doc)
      const prices = stored<Record<string, [number, number] | undefined>>(row.prices ?? "{}"),
        stock = stored<Record<string, number | undefined>>(row.stock ?? "{}")
      return {
        ...doc,
        currency: region.currency,
        variants: doc.variants.map(v => ({
          ...v,
          amount: prices[v.id]?.[0] ?? null,
          original: prices[v.id]?.[1] ?? null,
          available: v.tracked ? (stock[v.id] ?? 0) : null,
        })),
      }
    },

    async channelFor(variantId: string): Promise<string | undefined> {
      const { channels } = await load()
      try {
        const id = await session
          .prepare(`SELECT m.group_id FROM variant v
          JOIN product p ON p.id = v.product_id
          JOIN membership m ON m.kind = 'channel' AND m.product_id = p.id
          JOIN json_each(?1) c ON c.value = m.group_id
          LEFT JOIN stock s ON s.variant_id = v.variant_id AND s.channel_id = m.group_id
          WHERE v.variant_id = ?2 AND p.doc IS NOT NULL
          ORDER BY coalesce(s.available, 1) DESC, m.group_id LIMIT 1`)
          .bind(channels, variantId)
          .first<string>("group_id")
        return id ?? undefined
      } catch (error) {
        if (!(error instanceof Error && /no such table/i.test(error.message))) {
          throw error
        }
        const id = await session
          .prepare(`SELECT m.group_id FROM product p JOIN json_each(p.doc, '$.variants') v ON v.value ->> 'id' = ?2
          JOIN membership m ON m.kind = 'channel' AND m.product_id = p.id JOIN json_each(?1) c ON c.value = m.group_id
          LEFT JOIN stock s ON s.variant_id = ?2 AND s.channel_id = m.group_id
          WHERE p.doc IS NOT NULL ORDER BY coalesce(s.available, 1) DESC, m.group_id LIMIT 1`)
          .bind(channels, variantId)
          .first<string>("group_id")
        return id ?? undefined
      }
    },

    async prices(region: Region, ids: Array<string>): Promise<Map<string, Record<string, [number, number]>>> {
      const { channels } = await load()
      const { results } = await session
        .prepare(
          `SELECT pr.product_id AS id, pr.variants FROM price pr JOIN product p ON p.id = pr.product_id
          WHERE pr.region_id = ?2 AND pr.product_id IN (SELECT value FROM json_each(?3)) AND p.doc IS NOT NULL AND ${IN_CHANNEL}`,
        )
        .bind(channels, region.id, JSON.stringify(ids.slice(0, 100)))
        .all<{ id: string; variants: string }>()
      return new Map(results.map(r => [r.id, stored<Record<string, [number, number]>>(r.variants)]))
    },
  }
}
