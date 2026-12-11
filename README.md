# israeli-supermarkets-api

Price-comparison catalog for Israeli supermarket chains. This repo has two
parts:

- **The read API**, deployed as **Vercel serverless functions** (`api/`,
  `lib/`). The shopping-list app reads the catalog through it.
- **The sync service** ([`sync-service/`](sync-service/README.md)), which runs
  on the home server. It scrapes the Cerberus price-transparency portal and
  writes catalog v2 (Postgres) directly.

The Vercel deployment is read-only. It has no sync endpoints, no cron and no
write secret.

Consumed by the [`marketing-app`](https://github.com/idolago94/marketing-app)
Expo client, which talks to this API over HTTP and never touches the database
directly.

## Architecture

```
Home server: sync-service ──► Cerberus portal (scrape → parse)
     │  (hourly deltas, nightly branch list + full sync)
     ▼
Postgres (catalog v2)
     ▲
Expo app ──► Vercel: GET /api/products/*, /api/v2/products/*  (x-api-key)
```

The v1 catalog (MongoDB, `/api/products/*`, `/api/departments`) is still
served, but nothing writes to it anymore. Removing it is a separate decision.

## Sync service

[`sync-service/`](sync-service/README.md) runs on an always-on machine (the
home server). It syncs every branch of every chain into catalog v2 on a
schedule (hourly deltas, plus a nightly branch list and full sync), and keeps
the full history of every run, step and log line in SQLite, with a local
dashboard. It has its own `package.json` and is excluded from the Vercel
deployment by `.vercelignore`. To install it on a machine, follow
[`sync-service/SETUP.md`](sync-service/SETUP.md).

It replaced the Vercel sync endpoints (`/api/sync/*`, `/api/v2/sync/*`) and
the GitHub Actions workflow that called them, which hit the 300s function
limit on the large chains.

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/products?chain=&department=&weighted=&limit=&cursor=` | `x-api-key` | Paginated catalog (keyset). `chain` filters + sorts cheapest-first; `department` (or `__none__`) and `weighted` (`0`/`1`) narrow the set. |
| `GET /api/products/search?q=&max=` | `x-api-key` | Prefix + keyword search. |
| `GET /api/products/:barcode` | `x-api-key` | Single product. |
| `PATCH /api/products/:barcode` | `x-api-key` | Update the product's `departments` (`{ "departments": ["...", "..."] }`; empty array clears them). |
| `GET /api/departments` | `x-api-key` | Distinct department names across the catalog (admin dropdown + app grouping). |

Static page: **`/admin.html`** — an RTL admin screen (in `public/`) that lists
every product with all of its info, lets you assign each product to **multiple
departments** (pick from existing ones or add a new one) inline, and filter the
catalog by department / chain (סופר) / weighted (שקיל). It calls the read/PATCH
endpoints above with an `x-api-key` you paste in (stored in `localStorage`).

## Product fields (v1, MongoDB)

These documents are no longer updated: the sync service writes catalog v2
only. Each product document carries everything the parser extracts from the Cerberus
`Item`, plus manually-assigned departments:

| Field | Source | Notes |
|---|---|---|
| `name`, `nameLower` | `ItemName` (canonical) | Canonical display name — the **shortest** of the per-chain names (`prices.<chain>.name`), recomputed on every sync so it's stable regardless of chain sync order (see `pickCanonicalName` in `lib/parse.ts`). |
| `keywords[]` | `ItemName` | Word-prefix search tokens, unioned across chains. |
| `prices.<chain>.name` | `ItemName` | The product name as this chain writes it; feeds the canonical `name`. |
| `brand` | `ManufactureName` | Manufacturer; omitted when "לא ידוע". |
| `unitQty` | `Quantity` + `UnitOfMeasure` | Derived display label ("1.32 ליטר"). |
| `measure.unitQty` | `UnitQty` | The unit the item is priced by. |
| `measure.quantity` | `Quantity` | Numeric size. |
| `measure.unitOfMeasure` | `UnitOfMeasure` | Unit of `quantity`. |
| `measure.qtyInPackage` | `QtyInPackage` | Units per package. |
| `measure.isWeighted` | `bIsWeighted` | Sold by weight (deli/produce). |
| `prices.<chain>.price` | `ItemPrice` | Cheapest shelf price across the chain's branches (see [Branches](#branches--per-branch-prices) below). |
| `prices.<chain>.unitOfMeasurePrice` | `UnitOfMeasurePrice` | Price per unit of measure (₪/ליטר), from the branch that has the cheapest price. |
| `prices.<chain>.allowDiscount` | `AllowDiscount` | Whether the chain allows discounts, from the branch that has the cheapest price. |
| `prices.<chain>.priceVaries` | derived | `true` when the chain's branches don't all sell the item at `price` — i.e. it's the cheapest of several, not a flat chain-wide price. |
| `departments[]` | **manual** | One or more categories, set via the admin screen / PATCH. Not in the source, so the sync never overwrites them — they survive every re-sync. The legacy single `department` field is still read for backward compatibility until a product is re-saved. |

## Source files

Each chain publishes prices **per physical branch**, not one chain-wide file.
`rami_levy` alone has about 100 branch files. How the sync service handles
them is in [`sync-service/README.md`](sync-service/README.md). The shared
fetching and parsing code lives in `lib/` (`cerberus.ts`, `branches.ts`,
`parse.ts`, `stores.ts`).

Branch files are named `<Type><chainId>-<subChainId>-<storeId>-<YYYYMMDD>-<HHMMSS>.gz`.
`rami_levy` branch `039` still publishes an older layout —
`pricefull7290058140886-039-202610110515.gz`: lowercase, no sub-chain segment,
a 12-digit timestamp, a **ZIP** body despite the `.gz` name, and `<ItemNm>`
instead of `<ItemName>` inside. `lib/cerberus.ts` and `lib/parse.ts` accept
both layouts (archives are detected by their magic bytes, not their
extension).

Files published more than `MAX_FILE_AGE_DAYS` (7, `lib/branches.ts`) before
the newest file in the same listing are ignored: the portal keeps listing
files of branches that stopped publishing (e.g. `rami_levy` legacy deltas from
July 2026), and their months-old prices must not leak into the chain's
minimum.

## Environment variables

See [`.env.example`](.env.example). Set these in the Vercel project settings:

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | Atlas SRV connection string (v1 read API). |
| `MONGODB_DB` | Database name (defaults to `catalog`). |
| `CATALOG_API_KEY` | The app sends it in `x-api-key` on every read. |
| `DATABASE_URL` | Pooled Postgres connection string (v2 read API). |

The sync service has its own environment, in `sync-service/.env`
(see [`sync-service/SETUP.md`](sync-service/SETUP.md)).

## Deploy

The repository root *is* the service, so no Root Directory override is needed.

**Via the dashboard (recommended)** — import this repo at
[vercel.com/new](https://vercel.com/new), add the environment variables
above, and deploy. Every push to `main` then redeploys automatically.

**Via the CLI:**

```bash
vercel link           # once, creates the Vercel project
vercel env add ...    # add the vars above (or via the dashboard)
vercel --prod
```

Full step-by-step setup, including MongoDB Atlas and the app side, is in
[`docs/SETUP.md`](docs/SETUP.md).

## Failure reporting (GitHub issues)

The sync service files every sync failure as a GitHub issue labelled
`sync-failure`, one issue per distinct problem. Details are in
[`sync-service/README.md`](sync-service/README.md#failure-notifications). What
a failure records is defined in `lib/syncFailures.ts`, and the issue format
and deduplication in `lib/githubIssues.ts`.

## Tests

```bash
npm test        # node:test via ts-node — no database or network needed
npm run build   # type check (api, lib, scripts, tests)
```

## Downloading a chain's raw catalog locally

`scripts/download-catalog.ts` bypasses MongoDB entirely: it logs into Cerberus,
grabs the chain's latest `PriceFull` file, and writes both the raw XML and a
parsed JSON to disk. Useful for inspecting a chain's source data without
touching the database — no env vars required.

```bash
npx ts-node scripts/download-catalog.ts <chainId> [outDir]

# e.g.
npx ts-node scripts/download-catalog.ts osher_ad ./out
```

Known `chainId`s: `osher_ad`, `rami_levy`, `yohananof`, `tiv_taam` (see `CHAINS`
in `lib/chains.ts`). `outDir` defaults to the current directory. Output files:

- `<chainId>.PriceFull.xml` — the raw file as published by the chain.
- `<chainId>.catalog.json` — the same data parsed via `lib/parse.ts`
  (`code`, `name`, `price`, `brand`, unit/measure fields, etc.).

The download only covers the chain's default listed branch (no `storeId`
filter) — it fetches whichever single store's `PriceFull` file the portal
lists first for that chain.

## Catalog v2 (Postgres)

A relational rewrite of the catalog. The sync service writes it, and the
`/api/v2/*` endpoints read it. v1's per-chain aggregate price made "cheapest
across branches" a write-time computation that a delta sync could only get
partially right. In v2 every (product, store) price is its own row, so
"cheapest" is `MIN(price)` at read time — always correct, and a branch that
didn't change never needs to be touched to keep it that way.

**Schema** (`supabase/migrations/20260817000000_catalog_v2_schema.sql`):

| Table | Grain | Notes |
|---|---|---|
| `chains` | one row per chain | Kept in sync with the `CHAINS` config in `lib/chains.ts` (id/name/username) on every sync — that constant is still the source of truth for Cerberus login credentials. |
| `stores` | one row per branch | `unique (chain_id, store_code)`. Carries `last_price_file`/`last_price_size`/`last_price_modified` — a HEAD-metadata proxy, not a content hash, so an unchanged branch can be skipped *without downloading it* (a real hash would need the download to compute, defeating the point). |
| `products` | one row per barcode | Everything except price: brand, measure fields, `keywords[]` (union of word-prefix tokens across every store's name for the barcode), and manually-assigned `departments[]` (sync never writes this column). `name`/`name_lower` are the shortest of every linked `prices.item_name` — same `pickCanonicalName` rule as v1, recomputed after every sync. |
| `prices` | one row per **(product, store)** | `primary key (product_id, store_id)`. Also carries `item_name` (that store's own name for the barcode — needed for the canonical-name/keyword computation above) and `unit_of_measure_price`/`allow_discount`. |

**Sync**: done by the sync service, through `lib/v2Writer.ts`. Per chain it
refreshes `stores`, downloads only the branches whose files changed, upserts
`products`/`prices`, deletes a branch's price rows for barcodes no longer in
its file, then recomputes `name`/`name_lower`/`keywords` for the products it
touched. See [`sync-service/README.md`](sync-service/README.md).

**Read API** (`x-api-key`, same `CATALOG_API_KEY` as v1):

| Route | Purpose |
|---|---|
| `GET /api/v2/products?chain=&limit=&cursor=` | Paginated catalog. `chain` unset → alphabetical; `chain` set → only that chain's products, cheapest-in-chain first. Returns an aggregate per product (`cheapestPrice`/`priciestPrice`/`priceVaries`/`storeCount`) — not a full per-store array, which would be up to ~100 rows per product on a 30-product page. |
| `GET /api/v2/products/search?q=&limit=&cursor=` | Same word-prefix keyword search as v1 (`keywords @>`, every token required), same aggregate shape as the browse endpoint. |
| `GET /api/v2/products/:barcode` | The one place the full per-store breakdown lives — every branch that carries the barcode, with its own price, cheapest first. This is the actual point of the v2 schema, so it's a dedicated endpoint rather than bolted onto the list response. |

No PATCH/admin endpoint yet — v2 has no editable fields of its own (departments aren't populated; see gaps below).

**Display screen**: **`/catalog-v2.html`** (in `public/`) — read-only RTL page
listing v2's catalog with search, a chain filter, and price-range chips;
clicking a product expands its full per-branch breakdown (fetched from the
detail endpoint on first expand). Same `x-api-key`-in-`localStorage` pattern
as `/admin.html`, and reuses the same stored key.

**Known gaps:**
- No data has been migrated from v1's MongoDB (departments assigned via the
  v1 admin screen don't carry over — v2's `departments` column exists in the
  schema but nothing populates it).
- `DATABASE_URL` should be a **pooled** connection string, any Postgres
  provider — a direct connection per invocation would exhaust Postgres'
  connection limit under concurrent Vercel invocations. This deployment uses
  Neon (Vercel Marketplace), whose `DATABASE_URL` is pooled by default
  (`-pooler` in the hostname); on Supabase pick "Transaction" mode, port 6543.

## Notes & limits

- MongoDB client connections are cached across warm invocations (`lib/mongo.ts`)
  to stay within the Atlas M0 connection limit.
