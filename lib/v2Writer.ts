import type postgres from 'postgres';
import { ChainConfig, fileTimestamp } from './cerberus';
import { ParsedItem, generateKeywords, pickCanonicalName } from './parse';
import { ParsedStore } from './stores';

// ─── Catalog v2 writes (Postgres) ───────────────────────────────────────────────
//
// Every write the v2 sync makes, as functions that take the connection (or an
// open transaction) as their first argument instead of importing lib/pg.ts.
// Two callers:
//   - lib/syncV2.ts, the Vercel /api/v2/sync/full endpoint, which passes the
//     shared pooled client;
//   - sync-service/, the local sync service, which opens its own client and
//     writes each branch in its own transaction (writeBranchFull /
//     writeBranchDelta), so a branch either lands completely or not at all.
// Not importing lib/pg.ts also means loading this module never requires
// DATABASE_URL, so it can be unit-tested and used by tooling.

/** A client or an open transaction — every helper works with either. */
export type Db = postgres.ISql<{}>;
/** Something that can open a transaction (a client, not a transaction). */
export type TxDb = Pick<postgres.Sql<{}>, 'begin'>;

// Row count per multi-row INSERT — comfortably under Postgres' 65535 bind
// parameter ceiling even at ~10 columns/row, without one insert per row.
export const UPSERT_CHUNK_SIZE = 2000;

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ─── chains ───────────────────────────────────────────────────────────────────

export async function upsertChain(db: Db, chain: ChainConfig): Promise<void> {
  await db`
    insert into chains (id, name_he, username, store_id_override)
    values (${chain.id}, ${chain.nameHe}, ${chain.username}, ${chain.storeId ?? null})
    on conflict (id) do update set
      name_he = excluded.name_he,
      username = excluded.username,
      store_id_override = excluded.store_id_override,
      updated_at = now()
  `;
}

// ─── stores (branch directory) ─────────────────────────────────────────────────

export interface StoreRow {
  id: number;
  lastPriceFile: string | null;
  lastPriceSize: string | null;
  lastPriceModified: string | null;
  /** fileTimestamp() of the newest delta (or full) file applied to this branch. */
  lastDeltaTs: string | null;
  /** Hash of the items the last full snapshot wrote (see branchContentHash). */
  lastPriceHash: string | null;
}

export async function loadStoreRows(db: Db, chainId: string): Promise<Map<string, StoreRow>> {
  const rows = await db<
    {
      id: number;
      store_code: string;
      last_price_file: string | null;
      last_price_size: string | null;
      last_price_modified: string | null;
      last_delta_ts: string | null;
      last_price_hash: string | null;
    }[]
  >`
    select id, store_code, last_price_file, last_price_size, last_price_modified, last_delta_ts, last_price_hash
    from stores where chain_id = ${chainId}
  `;
  const map = new Map<string, StoreRow>();
  for (const r of rows) {
    map.set(r.store_code, {
      id: r.id,
      lastPriceFile: r.last_price_file,
      lastPriceSize: r.last_price_size,
      lastPriceModified: r.last_price_modified,
      lastDeltaTs: r.last_delta_ts,
      lastPriceHash: r.last_price_hash,
    });
  }
  return map;
}

/** Upserts branch directory metadata (name/address/city) from a parsed Stores
 *  file. Doesn't touch the per-branch price-change columns. */
export async function writeStores(db: Db, chainId: string, list: ParsedStore[]): Promise<number> {
  for (const batch of chunk(list, UPSERT_CHUNK_SIZE)) {
    const rows = batch.map((s) => ({
      chain_id: chainId,
      store_code: s.storeId,
      sub_chain_id: s.subChainId ?? null,
      name: s.name,
      address: s.address ?? null,
      city: s.city ?? null,
      zip_code: s.zipCode ?? null,
      store_type: s.storeType ?? null,
    }));
    await db`
      insert into stores ${db(rows, 'chain_id', 'store_code', 'sub_chain_id', 'name', 'address', 'city', 'zip_code', 'store_type')}
      on conflict (chain_id, store_code) do update set
        sub_chain_id = excluded.sub_chain_id,
        name = excluded.name,
        address = excluded.address,
        city = excluded.city,
        zip_code = excluded.zip_code,
        store_type = excluded.store_type,
        updated_at = now()
    `;
  }
  return list.length;
}

/**
 * Creates a bare row for any branch that shows up in a price listing but
 * wasn't in the Stores file — defensive; every branch observed so far
 * publishes both, but a price row can't exist without a stores.id to point
 * at. Existing rows are left untouched.
 */
export interface ClosedStoresResult {
  /** Store codes deleted, with their prices. */
  deleted: string[];
  /** Set when nothing was deleted because too many would have been. */
  refused?: string;
}

/**
 * Deletes a chain's branches that have closed: in neither its latest Stores
 * file nor its current PriceFull listing (`keepCodes`, the union of both).
 * Their price rows go with them (on delete cascade). Products left without
 * prices are removed by deleteOrphanProducts.
 *
 * A truncated or broken listing must not wipe a chain, so nothing is deleted
 * when more than `maxShare` of the chain's branches would go, or when
 * `keepCodes` is empty.
 */
export async function deleteClosedStores(
  db: Db,
  chainId: string,
  keepCodes: string[],
  maxShare = 0.2,
): Promise<ClosedStoresResult> {
  if (!keepCodes.length) return { deleted: [], refused: 'no branches listed' };
  const rows = await db<{ store_code: string; closed: boolean }[]>`
    select store_code, not (store_code = any(${keepCodes})) as closed
    from stores where chain_id = ${chainId}
  `;
  const closed = rows.filter((r) => r.closed).map((r) => r.store_code).sort();
  if (!closed.length) return { deleted: [] };
  if (closed.length > rows.length * maxShare) {
    return {
      deleted: [],
      refused: `${closed.length} of ${rows.length} branches are missing from the listings (over ${Math.round(maxShare * 100)}%)`,
    };
  }
  await db`delete from stores where chain_id = ${chainId} and store_code = any(${closed})`;
  return { deleted: closed };
}

export async function ensureStoreRows(db: Db, chainId: string, storeCodes: string[]): Promise<void> {
  if (!storeCodes.length) return;
  for (const batch of chunk(storeCodes, UPSERT_CHUNK_SIZE)) {
    const rows = batch.map((code) => ({ chain_id: chainId, store_code: code, name: code }));
    await db`
      insert into stores ${db(rows, 'chain_id', 'store_code', 'name')}
      on conflict (chain_id, store_code) do nothing
    `;
  }
}

// ─── products ─────────────────────────────────────────────────────────────────

/**
 * Upserts the product-intrinsic fields (brand/measure/unitQty) and returns a
 * barcode -> id map. `name`/`name_lower` are only used to satisfy the
 * not-null columns on a brand-new row — on conflict they're left alone, owned
 * instead by recomputeNamesAndKeywords, which derives them from every store's
 * item_name, not just whichever item happened to upsert last.
 *
 * Rows are written in barcode order. Several branch transactions upsert
 * overlapping products at the same time; taking the row locks in one global
 * order is what keeps them from deadlocking each other.
 */
export async function upsertProducts(db: Db, items: ParsedItem[]): Promise<Map<string, number>> {
  const barcodeToId = new Map<string, number>();
  if (!items.length) return barcodeToId;

  const byBarcode = new Map<string, ParsedItem>();
  for (const item of items) byBarcode.set(item.code, item);
  const sorted = [...byBarcode.values()].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

  for (const batch of chunk(sorted, UPSERT_CHUNK_SIZE)) {
    const rows = batch.map((item) => ({
      barcode: item.code,
      name: item.name,
      name_lower: item.name.toLowerCase(),
      brand: item.brand ?? null,
      unit_qty: item.unitQty ?? null,
      measure_unit_qty: item.measureUnitQty ?? null,
      measure_quantity: item.quantity ?? null,
      measure_unit_of_measure: item.unitOfMeasure ?? null,
      measure_qty_in_package: item.qtyInPackage ?? null,
      measure_is_weighted: item.isWeighted ?? null,
    }));

    const result = await db<{ id: number; barcode: string }[]>`
      insert into products ${db(
        rows as any,
        'barcode', 'name', 'name_lower', 'brand', 'unit_qty',
        'measure_unit_qty', 'measure_quantity', 'measure_unit_of_measure',
        'measure_qty_in_package', 'measure_is_weighted',
      )}
      on conflict (barcode) do update set
        brand = coalesce(excluded.brand, products.brand),
        unit_qty = coalesce(excluded.unit_qty, products.unit_qty),
        measure_unit_qty = coalesce(excluded.measure_unit_qty, products.measure_unit_qty),
        measure_quantity = coalesce(excluded.measure_quantity, products.measure_quantity),
        measure_unit_of_measure = coalesce(excluded.measure_unit_of_measure, products.measure_unit_of_measure),
        measure_qty_in_package = coalesce(excluded.measure_qty_in_package, products.measure_qty_in_package),
        measure_is_weighted = coalesce(excluded.measure_is_weighted, products.measure_is_weighted),
        updated_at = now()
      -- Only rewrite a row whose fields actually change. Nearly every product
      -- is unchanged from branch to branch; rewriting it anyway left a dead
      -- row version per product per branch, and bloated the table.
      where (
        products.brand, products.unit_qty, products.measure_unit_qty, products.measure_quantity,
        products.measure_unit_of_measure, products.measure_qty_in_package, products.measure_is_weighted
      ) is distinct from (
        coalesce(excluded.brand, products.brand),
        coalesce(excluded.unit_qty, products.unit_qty),
        coalesce(excluded.measure_unit_qty, products.measure_unit_qty),
        coalesce(excluded.measure_quantity, products.measure_quantity),
        coalesce(excluded.measure_unit_of_measure, products.measure_unit_of_measure),
        coalesce(excluded.measure_qty_in_package, products.measure_qty_in_package),
        coalesce(excluded.measure_is_weighted, products.measure_is_weighted)
      )
      returning id, barcode
    `;
    for (const r of result) barcodeToId.set(r.barcode, r.id);

    // Rows left as they were aren't returned: look their ids up.
    const missing = batch.map((item) => item.code).filter((code) => !barcodeToId.has(code));
    if (missing.length) {
      const existing = await db<{ id: number; barcode: string }[]>`
        select id, barcode from products where barcode = any(${missing})
      `;
      for (const r of existing) barcodeToId.set(r.barcode, r.id);
    }
  }
  return barcodeToId;
}

/**
 * Recomputes `name`/`name_lower` (shortest item_name across every store that
 * carries the product — pickCanonicalName, same rule as v1) and `keywords`
 * (union of generateKeywords over every one of those names) for a batch of
 * products, from their current `prices` rows. Returns how many changed. Run once per unique product
 * touched in a sync, after all of that sync's price rows are written — not
 * per store — so a product carried by 90 branches gets recomputed once, not
 * 90 times.
 *
 * Each batch runs in its own transaction that first locks its products in
 * **barcode** order (FOR NO KEY UPDATE), the same order upsertProducts locks
 * them in. Branch
 * writes of other chains are often still running when a chain recomputes;
 * locking in any other order (an UPDATE … FROM takes locks in join order)
 * deadlocks against them.
 */
export async function recomputeNamesAndKeywords(db: TxDb, productIds: number[]): Promise<number> {
  if (!productIds.length) return 0;
  let updated = 0;

  const sorted = [...new Set(productIds)].sort((a, b) => a - b);
  for (const batch of chunk(sorted, UPSERT_CHUNK_SIZE)) {
    updated += (await db.begin(async (tx) => {
      // FOR NO KEY UPDATE, not FOR UPDATE: branch price writes hold FOR KEY
      // SHARE locks on the products they reference (the prices foreign key),
      // in file order. FOR UPDATE conflicts with those and deadlocked against
      // them; FOR NO KEY UPDATE doesn't (the UPDATE below changes no key).
      await tx`select id from products where id = any(${batch}) order by barcode for no key update`;

      const rows = await tx<{ product_id: number; item_name: string }[]>`
        select product_id, item_name from prices where product_id = any(${batch})
        order by product_id, item_name
      `;
      const namesByProduct = new Map<number, string[]>();
      for (const r of rows) {
        const arr = namesByProduct.get(r.product_id);
        if (arr) arr.push(r.item_name);
        else namesByProduct.set(r.product_id, [r.item_name]);
      }

      const updates = [...namesByProduct.entries()].map(([id, names]) => {
        const name = pickCanonicalName(names);
        // Sorted, so the same names always give the same array and an
        // unchanged product compares equal below.
        const keywords = [...new Set(names.flatMap((n) => generateKeywords(n)))].sort();
        return { id, name, name_lower: name.toLowerCase(), keywords };
      });
      if (!updates.length) return 0;

      const result = await tx`
        update products p set
          name = u.name,
          name_lower = u.name_lower,
          keywords = u.keywords,
          updated_at = now()
        from (
          select * from jsonb_to_recordset(${tx.json(updates as any)})
            as u(id integer, name text, name_lower text, keywords text[])
        ) as u
        where p.id = u.id
          -- Skip products whose name and keywords are already right: most of
          -- them, on every run. Rewriting them bloated the table and its
          -- keyword (GIN) index.
          and (p.name, p.name_lower, p.keywords) is distinct from (u.name, u.name_lower, u.keywords)
      `;
      return result.count;
    })) as number;
  }
  return updated;
}

/**
 * Deletes products that no store sells any more: no row in `prices`. A
 * product loses its last price when every branch's full snapshot stops
 * listing it (deleteStalePrices), and a branch write that fails after its
 * products were committed can leave a product with no price at all.
 *
 * Runs in batches in barcode order and skips rows another
 * writer has locked, so it can't deadlock with branch writes. Call it when no
 * branch write of your own is running: a product deleted between a branch's
 * product upsert and its price insert fails that branch's write.
 */
export async function deleteOrphanProducts(db: Db, batchSize = 5000): Promise<number> {
  let deleted = 0;
  for (;;) {
    const result = await db`
      delete from products where id in (
        select p.id from products p
        where not exists (select 1 from prices pr where pr.product_id = p.id)
        order by p.barcode
        limit ${batchSize}
        for update skip locked
      )
    `;
    deleted += result.count;
    if (result.count < batchSize) return deleted;
  }
}

// ─── prices ───────────────────────────────────────────────────────────────────

export interface PriceRow {
  product_id: number;
  store_id: number;
  item_name: string;
  price: number;
  unit_of_measure_price: number | null;
  allow_discount: boolean | null;
}

export async function upsertPrices(db: Db, rows: PriceRow[]): Promise<void> {
  if (!rows.length) return;
  for (const batch of chunk(rows, UPSERT_CHUNK_SIZE)) {
    await db`
      insert into prices ${db(batch, 'product_id', 'store_id', 'item_name', 'price', 'unit_of_measure_price', 'allow_discount')}
      on conflict (product_id, store_id) do update set
        item_name = excluded.item_name,
        price = excluded.price,
        unit_of_measure_price = excluded.unit_of_measure_price,
        allow_discount = excluded.allow_discount,
        updated_at = now()
      -- Only rewrite a price row that changed. A full snapshot re-lists every
      -- item every night, and most prices don't move: rewriting them all left
      -- a dead row version per price per run. updated_at now means "this price
      -- last changed"; when a branch was last synced is stores.last_price_file.
      where (prices.item_name, prices.price, prices.unit_of_measure_price, prices.allow_discount)
        is distinct from (excluded.item_name, excluded.price, excluded.unit_of_measure_price, excluded.allow_discount)
    `;
  }
}

/** Removes this store's price rows for products that weren't in its latest
 *  file — a discontinued item, unlike v1 (Mongo), doesn't linger forever. One
 *  statement with an array-bound parameter, so it scales to a store's full
 *  item count (~7k) without hitting Postgres' per-statement param ceiling.
 *  An empty `keepProductIds` deletes nothing rather than everything — `<> all
 *  ([])` is vacuously true for every row, and callers already treat "zero
 *  items for a store" as a suspected parse failure, not a real empty store. */
export async function deleteStalePrices(db: Db, storeId: number, keepProductIds: number[]): Promise<number> {
  if (!keepProductIds.length) return 0;
  const result = await db`
    delete from prices
    where store_id = ${storeId} and product_id <> all(${keepProductIds})
  `;
  return result.count;
}

/** Turns parsed items into this store's price rows. */
export function priceRowsFor(items: ParsedItem[], storeId: number, barcodeToId: Map<string, number>): PriceRow[] {
  const rows = new Map<number, PriceRow>();
  for (const item of items) {
    const productId = barcodeToId.get(item.code);
    if (productId == null) continue;
    // A file listing the same barcode twice keeps the last occurrence — one
    // multi-row upsert can't touch the same (product, store) row twice.
    rows.set(productId, {
      product_id: productId,
      store_id: storeId,
      item_name: item.name,
      price: item.price,
      unit_of_measure_price: item.unitOfMeasurePrice ?? null,
      allow_discount: item.allowDiscount ?? null,
    });
  }
  return [...rows.values()];
}

/** How many of `rows` add a price or change one, versus what's stored now. */
async function countPriceChanges(db: Db, storeId: number, rows: PriceRow[]): Promise<number> {
  if (!rows.length) return 0;
  const existing = await db<{ product_id: number; price: string }[]>`
    select product_id, price from prices
    where store_id = ${storeId} and product_id = any(${rows.map((r) => r.product_id)})
  `;
  const before = new Map(existing.map((r) => [r.product_id, Number(r.price)]));
  return rows.filter((r) => before.get(r.product_id) !== r.price).length;
}

// ─── Per-branch atomic writes (local sync service) ────────────────────────────

/** Options every branch write takes, so a stuck or abandoned write can't hold
 *  locks and connections after its caller gave up on it. */
export interface WriteControl {
  /** Aborts the write between statements (the transaction rolls back). */
  signal?: AbortSignal;
  /** Postgres-side cap on each statement, so one that hangs (on a lock or on
   *  slow I/O) is cancelled by the server, not left running. Default 120 s. */
  statementTimeoutMs?: number;
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 120_000;

async function limitStatements(tx: Db, control: WriteControl): Promise<void> {
  const ms = Math.max(1, Math.round(control.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS));
  await tx.unsafe(`set local statement_timeout = ${ms}`);
}

/**
 * Upserts a branch's products before its own transaction, in short committed
 * batches (barcode order, so concurrent writers don't deadlock). Products are
 * shared by every branch of every chain: inside the branch transaction their
 * row locks would be held until it commits, so concurrent branches queued
 * behind each other on the shared rows. A product row without prices is
 * harmless: the read API only lists products that have prices, and the same
 * happens today when a product's last price is removed.
 */
async function upsertProductsCommitted(
  db: TxDb,
  items: ParsedItem[],
  control: WriteControl,
): Promise<Map<string, number>> {
  const byBarcode = new Map<string, ParsedItem>();
  for (const item of items) byBarcode.set(item.code, item);
  const sorted = [...byBarcode.values()].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

  const barcodeToId = new Map<string, number>();
  for (const batch of chunk(sorted, UPSERT_CHUNK_SIZE)) {
    control.signal?.throwIfAborted();
    const ids = (await db.begin(async (tx) => {
      await limitStatements(tx, control);
      return upsertProducts(tx, batch);
    })) as Map<string, number>;
    for (const [barcode, id] of ids) barcodeToId.set(barcode, id);
  }
  return barcodeToId;
}


export interface BranchWriteResult {
  storeId: number;
  productIds: number[];
  rowsWritten: number;
  rowsDeleted: number;
  /** Rows whose price is new or different from what was stored. */
  priceChanges: number;
  /** True when a delta file was already applied (cursor at or past it). */
  alreadyApplied?: boolean;
  /** Product id of every barcode the write sent a price for. */
  barcodeToId?: Map<string, number>;
}

/** Locks the branch's stores row for the rest of the transaction (creating a
 *  bare one if needed), so two writers to the same branch serialise. */
async function lockStoreRow(db: Db, chainId: string, storeCode: string): Promise<StoreRow> {
  await ensureStoreRows(db, chainId, [storeCode]);
  const [row] = await db<
    {
      id: number;
      last_price_file: string | null;
      last_price_size: string | null;
      last_price_modified: string | null;
      last_delta_ts: string | null;
      last_price_hash: string | null;
    }[]
  >`
    select id, last_price_file, last_price_size, last_price_modified, last_delta_ts, last_price_hash
    from stores where chain_id = ${chainId} and store_code = ${storeCode}
    for update
  `;
  return {
    id: row.id,
    lastPriceFile: row.last_price_file,
    lastPriceSize: row.last_price_size,
    lastPriceModified: row.last_price_modified,
    lastDeltaTs: row.last_delta_ts,
    lastPriceHash: row.last_price_hash,
  };
}

export interface FullBranchInput extends WriteControl {
  chainId: string;
  storeCode: string;
  file: string;
  /** The HEAD signature the file was fetched under. */
  size: string;
  modified: string;
  items: ParsedItem[];
  /** Hash of the branch's price state after this write (the sync service's
   *  stateHash), recorded so a later write can send only what changed. */
  contentHash?: string;
}

/**
 * Writes one branch's PriceFull snapshot. Its products are upserted first, in
 * short transactions of their own (upsertProductsCommitted). Then one
 * transaction writes its price rows, removes rows for items no longer in the
 * file, and records the branch's file signature — all of it or none of it. Also moves the branch's
 * delta cursor up to the snapshot's timestamp, since the snapshot already
 * contains every earlier delta. Idempotent: writing the same file twice leaves
 * the same rows.
 */
export async function writeBranchFull(db: Db & TxDb, input: FullBranchInput): Promise<BranchWriteResult> {
  if (!input.items.length) throw new Error(`refusing to write an empty PriceFull for store ${input.storeCode}`);
  const ts = fileTimestamp(input.file) || null;

  const barcodeToId = await upsertProductsCommitted(db, input.items, input);

  return (await db.begin(async (tx) => {
    const check = () => input.signal?.throwIfAborted();
    await limitStatements(tx, input);
    const store = await lockStoreRow(tx, input.chainId, input.storeCode);
    check();
    const rows = priceRowsFor(input.items, store.id, barcodeToId);
    const priceChanges = await countPriceChanges(tx, store.id, rows);
    check();
    await upsertPrices(tx, rows);
    check();
    const rowsDeleted = await deleteStalePrices(tx, store.id, rows.map((r) => r.product_id));
    check();
    await tx`
      update stores set
        last_price_file = ${input.file},
        last_price_size = ${input.size},
        last_price_modified = ${input.modified},
        last_price_hash = ${input.contentHash ?? null},
        last_delta_ts = case
          when ${ts}::text is null then last_delta_ts
          when last_delta_ts is null or last_delta_ts < ${ts}::text then ${ts}::text
          else last_delta_ts
        end,
        updated_at = now()
      where id = ${store.id}
    `;
    return {
      storeId: store.id,
      productIds: rows.map((r) => r.product_id),
      rowsWritten: rows.length,
      rowsDeleted,
      priceChanges,
      barcodeToId,
    };
  })) as BranchWriteResult;
}

export interface DeltaBranchInput extends WriteControl {
  chainId: string;
  storeCode: string;
  file: string;
  items: ParsedItem[];
  /** Apply even if the branch's cursor is already at or past this file
   *  (replaying a file on purpose). The cursor never moves backwards. */
  force?: boolean;
}

/**
 * Applies one intraday Price file to one branch. Its products are upserted
 * first, in short transactions of their own; then one transaction applies an
 * upsert of only the rows in the file (unlike a full snapshot, a barcode
 * missing from a delta is not deleted) and the branch's delta cursor. The
 * cursor is re-checked under the row lock, so a file that was committed just
 * before a crash is not applied twice when the task is retried.
 */
export async function writeBranchDelta(db: Db & TxDb, input: DeltaBranchInput): Promise<BranchWriteResult> {
  const ts = fileTimestamp(input.file);
  if (!ts) throw new Error(`delta file name has no timestamp: ${input.file}`);

  // Products first, in their own short transactions (see upsertProductsCommitted).
  // Skip them for a file that's already applied: a cheap read, no locks.
  const [cursor] = await db<{ last_delta_ts: string | null }[]>`
    select last_delta_ts from stores where chain_id = ${input.chainId} and store_code = ${input.storeCode}
  `;
  const appliedAlready = !input.force && !!cursor?.last_delta_ts && cursor.last_delta_ts >= ts;
  const barcodeToId = appliedAlready ? new Map<string, number>() : await upsertProductsCommitted(db, input.items, input);

  return (await db.begin(async (tx) => {
    const check = () => input.signal?.throwIfAborted();
    await limitStatements(tx, input);
    const store = await lockStoreRow(tx, input.chainId, input.storeCode);
    // Re-checked under the row lock: the authoritative test.
    if (!input.force && store.lastDeltaTs && store.lastDeltaTs >= ts) {
      return { storeId: store.id, productIds: [], rowsWritten: 0, rowsDeleted: 0, priceChanges: 0, alreadyApplied: true };
    }
    check();
    const rows = priceRowsFor(input.items, store.id, barcodeToId);
    const priceChanges = await countPriceChanges(tx, store.id, rows);
    check();
    await upsertPrices(tx, rows);
    check();
    await tx`
      update stores set
        last_delta_file = case when last_delta_ts is null or last_delta_ts < ${ts} then ${input.file} else last_delta_file end,
        last_delta_ts = case when last_delta_ts is null or last_delta_ts < ${ts} then ${ts} else last_delta_ts end,
        -- The branch's prices changed without a known state: whoever writes
        -- it next by difference must write it in full first.
        last_price_hash = null,
        updated_at = now()
      where id = ${store.id}
    `;
    return {
      storeId: store.id,
      productIds: rows.map((r) => r.product_id),
      rowsWritten: rows.length,
      rowsDeleted: 0,
      priceChanges,
      barcodeToId,
    };
  })) as BranchWriteResult;
}

export interface BranchChangesInput extends WriteControl {
  chainId: string;
  storeCode: string;
  /** 'full': a PriceFull snapshot (records its file signature, like
   *  writeBranchFull). 'delta': a Price file (moves the delta cursor, like
   *  writeBranchDelta). */
  kind: 'full' | 'delta';
  file: string;
  /** HEAD signature of a full file. */
  size?: string;
  modified?: string;
  /** Delta only: apply even if the cursor is at or past this file. */
  force?: boolean;
  /** The branch's stored state hash the changes apply on top of. */
  baseHash: string;
  /** The branch's state hash once they're applied. */
  newHash: string;
  /** Items whose product row must be upserted: barcodes new to this branch,
   *  or whose product fields changed. */
  products: ParsedItem[];
  /** Items whose price row is new or changed. */
  prices: ParsedItem[];
  /** Product ids of the branch's barcodes as last written. */
  knownIds: Map<string, number>;
  /** Product ids whose price rows the branch no longer lists. */
  deleteProductIds: number[];
}

export interface BranchChangesResult extends BranchWriteResult {
  /** False when the stored state hash isn't `baseHash` (nothing written):
   *  write the branch in full instead. */
  applied: boolean;
}

/**
 * Writes only what changed in a branch since its last write, worked out by
 * the caller from its own copy of that write. Valid only on top of the exact
 * state the caller diffed against: the branch's `last_price_hash` is checked
 * under the row lock, and if it isn't `baseHash` nothing is written and
 * `applied` is false. On success the hash becomes `newHash`. Products are
 * upserted first in short transactions of their own, as in writeBranchFull.
 */
export async function writeBranchChanges(db: Db & TxDb, input: BranchChangesInput): Promise<BranchChangesResult> {
  const ts = fileTimestamp(input.file) || null;
  if (input.kind === 'delta' && !ts) throw new Error(`delta file name has no timestamp: ${input.file}`);
  const notApplied = (storeId = 0): BranchChangesResult => ({
    applied: false, storeId, productIds: [], rowsWritten: 0, rowsDeleted: 0, priceChanges: 0,
  });

  const barcodeToId = new Map(input.knownIds);
  if (input.products.length) {
    for (const [barcode, id] of await upsertProductsCommitted(db, input.products, input)) barcodeToId.set(barcode, id);
  }

  try {
    return (await db.begin(async (tx) => {
      const check = () => input.signal?.throwIfAborted();
      await limitStatements(tx, input);
      const store = await lockStoreRow(tx, input.chainId, input.storeCode);
      if (store.lastPriceHash !== input.baseHash) return notApplied(store.id);
      if (input.kind === 'delta' && !input.force && store.lastDeltaTs && store.lastDeltaTs >= ts!) {
        return { applied: true, storeId: store.id, productIds: [], rowsWritten: 0, rowsDeleted: 0, priceChanges: 0, alreadyApplied: true };
      }
      check();

      const rows = priceRowsFor(input.prices, store.id, barcodeToId);
      const expected = new Set(input.prices.map((i) => i.code)).size;
      if (rows.length !== expected) throw new Error(`${expected - rows.length} changed items have no product id`);
      await upsertPrices(tx, rows);
      check();

      let rowsDeleted = 0;
      if (input.deleteProductIds.length) {
        const result = await tx`
          delete from prices where store_id = ${store.id} and product_id = any(${input.deleteProductIds})
        `;
        rowsDeleted = result.count;
      }
      check();

      if (input.kind === 'full') {
        await tx`
          update stores set
            last_price_file = ${input.file},
            last_price_size = ${input.size ?? null},
            last_price_modified = ${input.modified ?? null},
            last_price_hash = ${input.newHash},
            last_delta_ts = case
              when ${ts}::text is null then last_delta_ts
              when last_delta_ts is null or last_delta_ts < ${ts}::text then ${ts}::text
              else last_delta_ts
            end,
            updated_at = now()
          where id = ${store.id}
        `;
      } else {
        await tx`
          update stores set
            last_delta_file = case when last_delta_ts is null or last_delta_ts < ${ts} then ${input.file} else last_delta_file end,
            last_delta_ts = case when last_delta_ts is null or last_delta_ts < ${ts} then ${ts} else last_delta_ts end,
            last_price_hash = ${input.newHash},
            updated_at = now()
          where id = ${store.id}
        `;
      }
      return {
        applied: true,
        storeId: store.id,
        productIds: [...rows.map((r) => r.product_id), ...input.deleteProductIds],
        rowsWritten: rows.length,
        rowsDeleted,
        priceChanges: 0,
        barcodeToId,
      };
    })) as BranchChangesResult;
  } catch (err) {
    // A product id from the caller's copy no longer exists (the catalog was
    // changed behind the service's back): not applied, write it in full.
    if ((err as { code?: string }).code === '23503') return notApplied();
    throw err;
  }
}
