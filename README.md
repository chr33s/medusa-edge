# medusa-edge

Projects Medusa's published catalog into Cloudflare D1 and serves it from a Worker near the visitor. Medusa keeps
running wherever it already runs (carts, checkout, customers, admin).

```
Medusa ── plugin ── signed HTTPS ──▶ catalog Worker ──▶ D1
                                           │
           storefront ◀── JSON, cached ────┘   (or bind D1 directly via medusa-edge/read)
```

Requires Medusa ≥ 2.23.2 (v2) and Node ≥ 24. Uses only Medusa's public APIs (Query, subscribers, jobs, admin routes).

## Setup

**1. Deploy the Worker:**

```sh
npm install medusa-edge
npm install --save-dev wrangler
npx medusa-edge init edge --cors https://shop.example.com
npx wrangler login
npx medusa-edge deploy --dir edge
```

`init` writes `edge/worker.js`, `edge/wrangler.jsonc`, `edge/README.md`, and a generated secret in `edge/.dev.vars` (gitignored); pass `--name` to set the Worker and database name or `--force` to overwrite.
`deploy` creates the D1 database, applies migrations, deploys the Worker, and prints its URL. Re-run `deploy` after
config changes or upgrades. For a custom domain, add `routes` to `edge/wrangler.jsonc`.

**2. Enable the plugin** in `medusa-config.ts`:

```ts
plugins: [
  { resolve: "medusa-edge", options: { url: process.env.MEDUSA_EDGE_URL, secret: process.env.MEDUSA_EDGE_SECRET } },
]
```

Set `MEDUSA_EDGE_URL` and `MEDUSA_EDGE_SECRET`, restart Medusa, and run the initial backfill:

```sh
curl -X POST "$MEDUSA_URL/admin/medusa-edge/projection?wait=true" -H "Authorization: Bearer $ADMIN_TOKEN"
```

| Plugin option | Default              | Description                                                                 |
| ------------- | -------------------- | --------------------------------------------------------------------------- |
| `url`         | `MEDUSA_EDGE_URL`    | Catalog Worker origin (`https:` required except localhost)                  |
| `secret`      | `MEDUSA_EDGE_SECRET` | Shared HMAC secret (≥ 32 characters)                                        |
| `ingest`      | `MEDUSA_EDGE_INGEST` | Worker ingest path, if its `ingest` option is set (`/__medusa-edge/ingest`) |
| `db`          | —                    | `() => env.CATALOG` D1 getter instead of `url`/`secret` (Medusa in Worker)  |
| `debounceMs`  | `250`                | Event batching window (ms)                                                  |

If unconfigured, the plugin logs a warning once and stays inactive.

## Sync & consistency

- **Batched events:** Subscribers debounce events (250 ms, max 2 s, or 100 products) and re-read each product once per
  batch, awaiting the write so failures trigger retries.
- **Monotonic ordering:** Each read grabs a D1 sequence number first; older writes never overwrite newer ones, and
  deleted/unpublished products leave tombstones.
- **Sweeps:** An hourly job (`17 * * * *`), `POST /admin/medusa-edge/projection`, and catalog-wide changes (regions,
  stock location links, deleted product types) reconcile all products and remove stale ones. One sweep runs at a time
  across processes (10-minute stale lock timeout).
- **Reference data:** Regions, collections, categories, locales and publishable keys are re-read every minute, since
  Medusa emits no event when a key is created, revoked or deleted. An older snapshot never replaces a newer one.
- **Stock:** Inventory level and reservation events update availability, so orders lower it without waiting for a sweep.
- **Price list schedules:** A 5-minute job emits `price-list.updated` when active price lists start or end.
- **Ingest auth:** HMAC-SHA256 signed requests with a 5-minute replay window; refused when no secret is configured.
- **Caching:** Responses are cached in Workers Cache keyed by a catalog version (re-checked every ~1 s per isolate)
  with `max-age=10` for browsers. The version and the data are read in one D1 session, so read replicas can't cache
  old data under a new version.

`GET /admin/medusa-edge/projection` returns `{ enabled, last_sweep }`.

## Read API

Served under `/catalog`. Every request requires a publishable key (`x-publishable-api-key` header or `?key=`) and only
returns products in that key's sales channels; an unknown or revoked key gets `401`. Optional locale: `x-medusa-locale` header or `?locale=`. Region:
`region_id=` or `country=` (ISO 2).

| Endpoint                                   | Response                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `GET /catalog/regions`                     | `{ regions: [{ id, name, currency, countries: [{ code, name }] }] }`                                          |
| `GET /catalog/collections`                 | `{ collections: [{ id, handle, title }] }`                                                                    |
| `GET /catalog/categories`                  | `{ categories: [{ id, handle, title, description, parent_id, rank, path }] }`                                 |
| `GET /catalog/locales`                     | `{ locales: [{ code, name }] }`                                                                               |
| `GET /catalog/products?country=dk`         | `{ products: [{ id, handle, title, thumbnail, currency, amount, original }], more }`                          |
| `GET /catalog/facets?country=dk`           | `{ categories, tags, values: [{ value, count }], price: { min, max } }`                                       |
| `GET /catalog/products/:handle?country=dk` | `{ product: { …, currency, variants: [{ id, title, sku, tracked, options, amount, original, available }] } }` |
| `GET /catalog/variants/:id/channel`        | `{ sales_channel_id }` (channel for adding the variant to a cart)                                             |

List/facet query params: `q` (FTS5 search), `collection`, `category` (handle or ID), `sort` (`new`, `price`, `-price`,
`title`, `-title`, `relevance`), `page` (1–1000), `size` (1–100, default 24), `values`, `tags`, `categories`
(comma-separated), `min`, `max`, `sale=true`. `available` is capped at 10 (`null` if untracked). Errors return
`{ type, message }`. CORS allows origins in `STORE_CORS` (comma-separated or `*`) without credentials.

### Read limits

Lists and facets that aren't cached go through the whole catalog, so they are limited: by default 100 a minute for one
client and 1200 a minute for all, at each Cloudflare location. Servers' signed visitors (below) have a total of their
own, so D1 can get twice that. Over a limit, the answer is `429` with `retry-after: 60`. Cached responses, product pages
and the other endpoints aren't limited. Change the numbers under `ratelimits` in `edge/wrangler.jsonc` to suit your
traffic, catalog size and D1 budget. The counts are approximate, and many clients together can still use up the total:
add a Cloudflare WAF rule if that happens.

A config from before these bindings gets the same numbers in each isolate, which is weaker. Add `ratelimits` as in
[the template](template/wrangler.jsonc), with two `namespace_id` numbers that nothing else in your account uses.

A client is an IPv4 address or an IPv6 /56. **A server or another Worker that calls the API for its visitors must sign
each visitor's address**: otherwise they all share one allowance, which one visitor, or for a Worker anyone else's
Worker, can use up. Use a secret of its own (≥ 32 characters, not `MEDUSA_EDGE_SECRET`, which can write the catalog):

```sh
npx wrangler secret put MEDUSA_EDGE_VISITOR_SECRET   # in edge/
```

```js
import { visitorHeaders } from "medusa-edge/sign"

const headers = { "x-publishable-api-key": key, ...(await visitorHeaders(secret, visitorAddress)) }
```

Take `visitorAddress` from something visitors can't set themselves, such as `cf-connecting-ip` behind Cloudflare, and
keep the secret out of the browser. For a job that pages through the catalog, such as a sitemap, raise the limit or read
D1 directly.

Use this API for browsing/search/product pages and Medusa's Store API for carts and checkout.

### Custom Worker / Direct D1

```js
import { createCatalogWorker } from "medusa-edge/worker"

export default createCatalogWorker({
  base: "/catalog",
  maxAge: 10,
  fallback: (req, env, ctx) => env.ASSETS.fetch(req),
})
```

Additional options: `binding` (`CATALOG`), `secret` (`MEDUSA_EDGE_SECRET`), `visitorSecret`
(`MEDUSA_EDGE_VISITOR_SECRET`), `readLimit` (`READ_LIMIT`), `readLimitTotal` (`READ_LIMIT_TOTAL`), `ingest` (`/__medusa-edge/ingest`; set the
plugin's `ingest` option to the same path).

Read directly from a storefront Worker bound to the same D1 database:

```js
import { catalog } from "medusa-edge/read"

const shop = catalog(env.CATALOG, { key: publishableKey, locale: "da-DK" })
const region = await shop.region("dk")
const { products, more } = await shop.list(region, { q: "shirt", sort: "price", page: 1, size: 24 })
const product = await shop.product(region, "shirt")
```

Types (`Card`, `ProductDoc`, `PricedVariant`, `Region`, …) are exported from `medusa-edge/types`.

## Scope

Projected: published products, region calculated/original prices, per-channel stock (capped at 10), translations,
collections, categories, tags, types, option values, and FTS5 search (title, subtitle, description, variant SKUs and
titles, option values, tags, type, collection, category names, and translations).

Not projected: customer-group prices, tax-inclusive prices, metadata, unpublished products.

## Development

```sh
npm install
npm test             # node --test directly on src/ (Node type stripping); test/integration.test.ts runs a build in workerd
npm run lint         # oxlint
npm run format       # oxfmt
npm run check        # format:check, lint, build, typecheck, test
```

## License

MIT
