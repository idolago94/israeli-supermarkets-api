import { createHash } from 'crypto';
import type { ParsedItem } from '../../lib/parse';
import type { DB } from './db';

// ─── Branch mirror ──────────────────────────────────────────────────────────────
//
// The service's own copy of what it last wrote for each branch: one row per
// barcode with its product id, its price, and short hashes of its price fields
// and product fields. A new file is diffed against this copy in memory, and
// only the difference is sent to the catalog (writeBranchChanges), instead of
// every item checked against Postgres.
//
// The copy is only trusted while it describes what the catalog holds. Every
// write the service makes stores a hash of the branch's resulting state, both
// here and in stores.last_price_hash; a write by difference is applied only if
// the two still match (checked under the branch's row lock). Anything that
// changes the branch otherwise (a delta written without the copy, the Vercel
// sync, a reset) leaves the hashes different, and the next full file is written
// in full, which rebuilds the copy.

export interface MirrorRow {
  productId: number;
  price: number;
  priceKey: string;
  productKey: string;
}

export interface Mirror {
  hash: string;
  rows: Map<string, MirrorRow>;
}

/** A branch row before its product id is known. */
export type NextRow = Omit<MirrorRow, 'productId'> & { productId?: number };

const short = (value: unknown[]): string => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 16);

/** The fields that make up the branch's price row. */
export function priceKey(item: ParsedItem): string {
  return short([item.name, item.price, item.unitOfMeasurePrice ?? null, item.allowDiscount ?? null]);
}

/** The product fields an item contributes to the shared products row. */
export function productKey(item: ParsedItem): string {
  return short([
    item.brand ?? null,
    item.unitQty ?? null,
    item.measureUnitQty ?? null,
    item.quantity ?? null,
    item.unitOfMeasure ?? null,
    item.qtyInPackage ?? null,
    item.isWeighted ?? null,
  ]);
}

/** Hash of a branch's price state: its barcodes and their price rows,
 *  independent of order. Product ids and product fields aren't part of it. */
export function stateHash(rows: Map<string, { priceKey: string }>): string {
  const hash = createHash('sha256').update('branch-state-v1\n');
  for (const barcode of [...rows.keys()].sort()) hash.update(`${barcode}\t${rows.get(barcode)!.priceKey}\n`);
  return hash.digest('hex');
}

/** Items deduplicated by barcode, last occurrence wins (as priceRowsFor does). */
function byBarcode(items: ParsedItem[]): Map<string, ParsedItem> {
  const m = new Map<string, ParsedItem>();
  for (const item of items) m.set(item.code, item);
  return m;
}

function rowFor(item: ParsedItem, productId?: number): NextRow {
  return { productId, price: item.price, priceKey: priceKey(item), productKey: productKey(item) };
}

/** A full snapshot's rows, for a write in full. */
export function rowsForItems(items: ParsedItem[]): Map<string, NextRow> {
  const out = new Map<string, NextRow>();
  for (const [code, item] of byBarcode(items)) out.set(code, rowFor(item));
  return out;
}

export interface BranchPlan {
  /** Items whose product row must be upserted. */
  products: ParsedItem[];
  /** Items whose price row is new or changed. */
  prices: ParsedItem[];
  /** Barcodes the branch no longer lists, with their product ids. */
  deleted: Map<string, number>;
  knownIds: Map<string, number>;
  /** Rows whose price is new or different. */
  priceChanges: number;
  /** Changed or new rows to store in the copy once written. */
  upserts: Map<string, NextRow>;
  /** The branch's state hash once written. */
  hash: string;
  /** Nothing to write besides the file record. */
  empty: boolean;
}

function plan(base: Mirror, items: ParsedItem[], full: boolean): BranchPlan {
  const incoming = byBarcode(items);
  const products: ParsedItem[] = [];
  const prices: ParsedItem[] = [];
  const upserts = new Map<string, NextRow>();
  let priceChanges = 0;

  for (const [code, item] of incoming) {
    const before = base.rows.get(code);
    const next = rowFor(item, before?.productId);
    if (!before || before.productKey !== next.productKey) products.push(item);
    if (!before || before.priceKey !== next.priceKey) prices.push(item);
    if (!before || before.price !== next.price) priceChanges++;
    if (!before || before.priceKey !== next.priceKey || before.productKey !== next.productKey) upserts.set(code, next);
  }

  const deleted = new Map<string, number>();
  if (full) for (const [code, row] of base.rows) if (!incoming.has(code)) deleted.set(code, row.productId);

  const after = new Map<string, { priceKey: string }>(base.rows);
  for (const code of deleted.keys()) after.delete(code);
  for (const [code, row] of upserts) after.set(code, row);

  const knownIds = new Map<string, number>();
  for (const [code, row] of base.rows) knownIds.set(code, row.productId);

  return {
    products,
    prices,
    deleted,
    knownIds,
    priceChanges,
    upserts,
    hash: stateHash(after),
    empty: !products.length && !prices.length && !deleted.size,
  };
}

/** A full snapshot against the last write: rows it lists are upserted where
 *  they changed, rows it no longer lists are deleted. */
export function planFull(base: Mirror, items: ParsedItem[]): BranchPlan {
  return plan(base, items, true);
}

/** A delta file against the last write: only the rows it lists change. */
export function planDelta(base: Mirror, items: ParsedItem[]): BranchPlan {
  return plan(base, items, false);
}

/** Fills in product ids from a write's barcode → id map. Throws if one is
 *  missing: a copy without ids can't be diffed against later. */
export function withIds(rows: Map<string, NextRow>, ids: Map<string, number> | undefined): Map<string, MirrorRow> {
  const out = new Map<string, MirrorRow>();
  for (const [code, row] of rows) {
    const productId = ids?.get(code) ?? row.productId;
    if (productId == null) throw new Error(`no product id for barcode ${code}`);
    out.set(code, { ...row, productId });
  }
  return out;
}

export class BranchMirror {
  constructor(private readonly db: DB) {}

  load(chainId: string, storeCode: string): Mirror | undefined {
    const state = this.db
      .prepare('select hash from branch_mirror_state where chain_id = ? and store_code = ?')
      .get(chainId, storeCode) as { hash: string } | undefined;
    if (!state) return undefined;
    const rows = new Map<string, MirrorRow>();
    const stmt = this.db.prepare(
      'select barcode, product_id, price, price_key, product_key from branch_mirror_items where chain_id = ? and store_code = ?',
    );
    for (const r of stmt.iterate(chainId, storeCode) as Iterable<{
      barcode: string;
      product_id: number;
      price: number;
      price_key: string;
      product_key: string;
    }>) {
      rows.set(r.barcode, { productId: r.product_id, price: r.price, priceKey: r.price_key, productKey: r.product_key });
    }
    return { hash: state.hash, rows };
  }

  /** Replaces the branch's copy (after a write in full). */
  replace(chainId: string, storeCode: string, hash: string, rows: Map<string, MirrorRow>, now = Date.now()): void {
    this.db.transaction(() => {
      this.db.prepare('delete from branch_mirror_items where chain_id = ? and store_code = ?').run(chainId, storeCode);
      this.upsertRows(chainId, storeCode, rows);
      this.setHash(chainId, storeCode, hash, now);
    })();
  }

  /** Applies a write by difference to the branch's copy. */
  apply(
    chainId: string,
    storeCode: string,
    hash: string,
    upserts: Map<string, MirrorRow>,
    deleted: Iterable<string>,
    now = Date.now(),
  ): void {
    this.db.transaction(() => {
      const del = this.db.prepare('delete from branch_mirror_items where chain_id = ? and store_code = ? and barcode = ?');
      for (const code of deleted) del.run(chainId, storeCode, code);
      this.upsertRows(chainId, storeCode, upserts);
      this.setHash(chainId, storeCode, hash, now);
    })();
  }

  /** Forgets the branch's copy: its next full file is written in full. */
  drop(chainId: string, storeCode: string): void {
    this.db.transaction(() => {
      this.db.prepare('delete from branch_mirror_items where chain_id = ? and store_code = ?').run(chainId, storeCode);
      this.db.prepare('delete from branch_mirror_state where chain_id = ? and store_code = ?').run(chainId, storeCode);
    })();
  }

  private upsertRows(chainId: string, storeCode: string, rows: Map<string, MirrorRow>): void {
    const stmt = this.db.prepare(
      `insert into branch_mirror_items (chain_id, store_code, barcode, product_id, price, price_key, product_key)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict (chain_id, store_code, barcode) do update set
         product_id = excluded.product_id, price = excluded.price,
         price_key = excluded.price_key, product_key = excluded.product_key`,
    );
    for (const [code, r] of rows) stmt.run(chainId, storeCode, code, r.productId, r.price, r.priceKey, r.productKey);
  }

  private setHash(chainId: string, storeCode: string, hash: string, now: number): void {
    this.db
      .prepare(
        `insert into branch_mirror_state (chain_id, store_code, hash, updated_at) values (?, ?, ?, ?)
         on conflict (chain_id, store_code) do update set hash = excluded.hash, updated_at = excluded.updated_at`,
      )
      .run(chainId, storeCode, hash, now);
  }
}
