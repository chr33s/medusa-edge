import { rows } from "./source.ts"
import type { Filters, Query } from "./source.ts"
import type { Sink } from "./sink.ts"

export interface EventWork {
  products?: Array<string>
  stock?: Array<string>
  reference?: boolean
  sweep?: boolean
}

type Maybe = string | null | undefined
interface Linked {
  products?: Array<{ id: string } | null> | null
}
const strings = (v: unknown): Array<string> =>
  Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === "string") : []
const isId = (v: Maybe): v is string => typeof v === "string" && v !== ""
const idOf = (d: unknown): Maybe =>
  typeof d === "object" && d !== null && "id" in d && typeof d.id === "string" ? d.id : undefined
const productIds = (r: Linked) => (r.products ?? []).map(p => p?.id)

export const payloadIds = (data: unknown): Array<string> => [data].flat().map(idOf).filter(isId)

async function related<T>(
  query: Query,
  entity: string,
  fields: Array<string>,
  ids: Array<string>,
  pick: (row: T) => Array<Maybe>,
  withDeleted: boolean,
) {
  if (!ids.length) {
    return []
  }
  return (await rows<T>(query, { entity, fields, filters: { id: ids }, withDeleted })).flatMap(pick).filter(isId)
}
const productsWhere = async (query: Query, filters: Filters) =>
  (await rows<{ id: string }>(query, { entity: "product", fields: ["id"], filters })).map(p => p.id)

async function inPriceLists(query: Query, data: unknown, ids: Array<string>, deleted: boolean) {
  const named = [data]
    .flat()
    .flatMap(d => strings(typeof d === "object" && d !== null && "price_set_ids" in d ? d.price_set_ids : undefined))
  const sets = named.length
    ? named
    : await related<{ prices?: Array<{ price_set_id?: string } | null> | null }>(
        query,
        "price_list",
        ["prices.price_set_id"],
        ids,
        r => (r.prices ?? []).map(p => p?.price_set_id),
        deleted,
      )
  return related<{ variant?: { product_id?: string } | null }>(
    query,
    "price_set",
    ["variant.product_id"],
    [...new Set(sets)],
    r => [r.variant?.product_id],
    false,
  )
}

export async function workFor(
  { name, data }: { name: string; data: unknown },
  query: Query,
  sink: Sink,
): Promise<EventWork> {
  const ids = payloadIds(data),
    entity = name.slice(0, name.lastIndexOf(".")),
    deleted = name.endsWith(".deleted")
  const stockOf = async (items: Array<string>): Promise<EventWork> => {
    if (!items.length) {
      return {}
    }
    const links = await rows<{ variant_id: string }>(query, {
      entity: "product_variant_inventory_items",
      fields: ["variant_id"],
      filters: { inventory_item_id: [...new Set(items)] },
    })
    return { stock: links.map(l => l.variant_id) }
  }
  switch (entity) {
    case "product":
      return { products: ids }
    case "product-variant":
      return {
        products: await related<{ product_id?: string }>(
          query,
          "product_variant",
          ["product_id"],
          ids,
          r => [r.product_id],
          deleted,
        ),
      }
    case "product-option":
      return {
        products: await related<{ product_id?: string }>(
          query,
          "product_option",
          ["product_id"],
          ids,
          r => [r.product_id],
          deleted,
        ),
      }
    case "product-option-value":
      return {
        products: await related<{ option?: { product_id?: string } | null }>(
          query,
          "product_option_value",
          ["option.product_id"],
          ids,
          r => [r.option?.product_id],
          deleted,
        ),
      }
    case "product-tag":
      return { products: await related<Linked>(query, "product_tag", ["products.id"], ids, productIds, deleted) }
    case "price-list":
      return { products: await inPriceLists(query, data, ids, deleted) }
    case "inventory.inventory-level":
    case "inventory-level":
      return stockOf(
        await related<{ inventory_item_id?: string }>(
          query,
          "inventory_level",
          ["inventory_item_id"],
          ids,
          r => [r.inventory_item_id],
          true,
        ),
      )
    // A reservation changes what is available without an inventory level event.
    case "inventory.reservation-item":
    case "reservation-item":
      return stockOf(
        await related<{ inventory_item_id?: string }>(
          query,
          "reservation",
          ["inventory_item_id"],
          ids,
          r => [r.inventory_item_id],
          true,
        ),
      )
    case "LinkProductSalesChannel":
      return {
        products: [data]
          .flat()
          .map((d: unknown): Maybe =>
            typeof d === "object" && d !== null && "product_id" in d && typeof d.product_id === "string"
              ? d.product_id
              : undefined,
          )
          .filter(isId),
      }
    case "region":
    case "LinkSalesChannelStockLocation":
      return { sweep: true }
    case "product-category": {
      const seen = new Set(ids)
      const products: Array<string> = []
      let frontier = ids
      for (let depth = 0; frontier.length && depth < 10; depth++) {
        const cats = await rows<{
          products?: Array<{ id: string } | null> | null
          category_children?: Array<{ id?: string } | null> | null
        }>(query, {
          entity: "product_category",
          fields: ["products.id", "category_children.id"],
          filters: { id: frontier },
          withDeleted: deleted,
        })
        const next: Array<string> = []
        for (const c of cats) {
          for (const p of c.products ?? []) {
            if (isId(p?.id)) {
              products.push(p.id)
            }
          }
          for (const child of c.category_children ?? []) {
            if (isId(child?.id) && !seen.has(child.id)) {
              seen.add(child.id)
              next.push(child.id)
            }
          }
        }
        frontier = next
      }
      return { reference: true, products: [...new Set(products)] }
    }
    case "LinkPublishableApiKeySalesChannel":
    case "api-key":
    case "store":
      return { reference: true }
    case "sales-channel":
      return { reference: true, products: ids.length ? await sink.productsInChannels(ids) : [] }
    case "product-collection": {
      if (!ids.length) {
        return { reference: true }
      }
      const before = deleted ? await sink.productsInCollections(ids) : []
      return { reference: true, products: [...(await productsWhere(query, { collection_id: ids })), ...before] }
    }
    case "product-type":
      if (deleted) {
        return { sweep: true }
      }
      return { products: ids.length ? await productsWhere(query, { type_id: ids }) : [] }
    case "translation": {
      if (!ids.length) {
        return {}
      }
      const translations = await rows<{ reference: string; reference_id?: string }>(query, {
        entity: "translation",
        fields: ["reference", "reference_id"],
        filters: { id: ids },
        withDeleted: true,
      })
      const of = (kind: string) =>
        translations
          .filter(r => r.reference === kind)
          .map(r => r.reference_id)
          .filter(isId)
      const typed = of("product_type"),
        tagged = of("product_tag")
      const [fromVariants, fromOptions, fromValues, fromTypes, fromTags] = await Promise.all([
        related<{ product_id?: string }>(
          query,
          "product_variant",
          ["product_id"],
          of("product_variant"),
          r => [r.product_id],
          true,
        ),
        related<{ product_id?: string }>(
          query,
          "product_option",
          ["product_id"],
          of("product_option"),
          r => [r.product_id],
          true,
        ),
        related<{ option?: { product_id?: string } | null }>(
          query,
          "product_option_value",
          ["option.product_id"],
          of("product_option_value"),
          r => [r.option?.product_id],
          true,
        ),
        typed.length ? productsWhere(query, { type_id: typed }) : Promise.resolve([]),
        tagged.length ? productsWhere(query, { tags: { id: tagged } }) : Promise.resolve([]),
      ])
      return {
        reference: translations.some(r => r.reference === "product_category" || r.reference === "product_collection"),
        products: [...of("product"), ...fromVariants, ...fromOptions, ...fromValues, ...fromTypes, ...fromTags],
      }
    }
    default:
      return {}
  }
}

export const EVENTS = [
  ...["product", "product-variant", "product-option", "product-collection", "product-category"].flatMap(e => [
    `${e}.created`,
    `${e}.updated`,
    `${e}.deleted`,
    `${e}.restored`,
  ]),
  "region.created",
  "region.updated",
  "region.deleted",
  ...["product-option-value", "product-tag", "product-type"].flatMap(e => [`${e}.updated`, `${e}.deleted`]),
  "sales-channel.deleted",
  "store.updated",
  "api-key.created",
  "api-key.revoked",
  "api-key.deleted",
  ...["created", "updated", "deleted"].map(e => `translation.${e}`),
  ...["created", "updated", "deleted", "prices_added", "prices_updated", "prices_removed"].map(e => `price-list.${e}`),
  // From the inventory module and from the workflows: which of the two a change emits depends on what made it.
  ...["inventory.inventory-level", "inventory-level", "inventory.reservation-item", "reservation-item"].flatMap(e => [
    `${e}.created`,
    `${e}.updated`,
    `${e}.deleted`,
  ]),
  ...["LinkSalesChannelStockLocation", "LinkPublishableApiKeySalesChannel", "LinkProductSalesChannel"].flatMap(l => [
    `${l}.attached`,
    `${l}.detached`,
  ]),
]
