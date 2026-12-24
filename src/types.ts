export interface ProductDoc {
  id: string
  handle: string
  title: string
  subtitle: string | null
  description: string | null
  images: Array<string>
  options: Array<{ id: string; title: string; values: Array<string> }>
  variants: Array<{ id: string; title: string; sku: string | null; tracked: boolean; options: Record<string, string> }>
}

/** Lists must be deterministically ordered; records are hashed for change detection. */
export interface ProductRecord {
  doc: ProductDoc
  translations: Record<string, ProductDoc>
  thumbnail: string | null
  collection_id: string | null
  created_at: string
  channels: Array<string>
  categories: Array<string>
  tags: Array<string>
  values: Array<string>
  words: string
  prices: Array<{
    region_id: string
    currency: string
    amount: number
    original: number
    variants: Record<string, [number, number]>
  }>
}

export interface StockRow {
  variant_id: string
  channel_id: string
  available: number
}

export interface Region {
  id: string
  name: string
  currency: string
  countries: Array<{ code: string; name: string }>
}

export interface Collection {
  id: string
  handle: string
  title: string
  translations?: Record<string, { title: string }>
}

export interface Category {
  id: string
  handle: string
  title: string
  description: string | null
  parent_id: string | null
  rank: number
  /** Ancestor IDs from root to self. */
  path: Array<string>
  translations?: Record<string, { title: string; description: string | null }>
}

export interface Locale {
  code: string
  name: string
}

export type ReferenceRow =
  | { kind: "region"; id: string; doc: Region }
  | { kind: "collection"; id: string; doc: Collection }
  | { kind: "category"; id: string; doc: Category }
  | { kind: "key"; id: string; doc: { channels: Array<string> } }
  | { kind: "locale"; id: string; doc: Locale }

export interface Card {
  id: string
  handle: string
  title: string
  thumbnail: string | null
  currency: string | null
  amount: number | null
  original: number | null
}

export type PricedVariant = ProductDoc["variants"][number] & {
  amount: number | null
  original: number | null
  /** Null when inventory is not tracked. */
  available: number | null
}

export type Json = string | number | boolean | null | Array<Json> | JsonObject
export interface JsonObject {
  [key: string]: Json
}
