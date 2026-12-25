import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import postgres from 'postgres';
import { postgresTarget, Target } from '../src/target';
import { deleteClosedStores, deleteOrphanProducts, writeBranchFull } from '../../lib/v2Writer';

// Exercises lib/v2Writer.ts against a real Postgres with the catalog v2
// migrations applied (supabase/migrations/*.sql). Skipped unless
// SYNC_TEST_DATABASE_URL is set — it truncates the catalog tables.

const url = process.env.SYNC_TEST_DATABASE_URL;
const opts = { skip: url ? false : 'SYNC_TEST_DATABASE_URL not set' };

let sql: postgres.Sql;
let target: Target;
const chain = { id: 'test_chain', nameHe: 'בדיקה', username: 'test' };
const item = (code: string, price: number, name = `מוצר ${code}`) => ({ code, name, price });

before(async () => {
  if (!url) return;
  sql = postgres(url, { onnotice: () => {} });
  target = postgresTarget(url);
  await sql`truncate prices, products, stores, chains restart identity cascade`;
  await target.upsertChain(chain);
});
after(async () => {
  if (!url) return;
  await target.close();
  await sql.end();
});

test('writeBranchFull writes a branch atomically and removes items no longer listed', opts, async () => {
  const file = 'PriceFull1-001-001-20261113-030000.gz';
  let r = await target.writeBranchFull({
    chainId: chain.id, storeCode: '001', file, size: '10', modified: 'm1',
    items: [item('1000001', 5), item('1000002', 7), item('1000003', 9)],
  });
  assert.equal(r.rowsWritten, 3);
  assert.equal(r.priceChanges, 3);

  r = await target.writeBranchFull({
    chainId: chain.id, storeCode: '001', file, size: '11', modified: 'm2',
    items: [item('1000001', 5), item('1000002', 8)],
  });
  assert.equal(r.rowsDeleted, 1);
  assert.equal(r.priceChanges, 1);
  const states = await target.loadStoreStates(chain.id);
  assert.deepEqual(states.get('001'), {
    id: states.get('001')!['id' as never],
    lastPriceFile: file, lastPriceSize: '11', lastPriceModified: 'm2', lastDeltaTs: '20261113030000', lastPriceHash: null,
  });
});

test('a failing branch write leaves nothing behind', opts, async () => {
  const before = await sql`select count(*)::int as n from prices`;
  await assert.rejects(
    target.writeBranchFull({
      chainId: chain.id, storeCode: '002', file: 'PriceFull1-001-002-20261113-030000.gz', size: '1', modified: 'm',
      // A non-numeric price fails the prices insert — after the products were
      // already upserted in the same transaction.
      items: [item('2000001', 5), item('2000002', 'not-a-price' as unknown as number)],
    }),
  );
  const after = await sql`select count(*)::int as n from prices`;
  assert.equal(after[0].n, before[0].n);
  const [store] = await sql`select last_price_file from stores where chain_id = ${chain.id} and store_code = '002'`;
  assert.equal(store?.last_price_file ?? null, null, 'the branch signature is not recorded');
  // Products are committed before the branch transaction (so concurrent
  // branches don't hold each other's product locks). Without prices they're
  // invisible to the read API, which only lists products that have prices.
});

test('an aborted write stops and rolls back, leaving no open transaction', opts, async () => {
  const ctrl = new AbortController();
  ctrl.abort(new Error('step timed out'));
  await assert.rejects(
    target.writeBranchFull({
      chainId: chain.id, storeCode: '210', file: 'PriceFull1-001-210-20261113-030000.gz', size: '1', modified: 'm',
      items: [item('7000001', 5)], signal: ctrl.signal,
    }),
    /step timed out/,
  );
  const prices = await sql`select count(*)::int as n from prices pr join stores s on s.id = pr.store_id where s.store_code = '210'`;
  assert.equal(prices[0].n, 0);
});

test('a write stuck on a lock is cancelled by the statement timeout', opts, async () => {
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '211', file: 'PriceFull1-001-211-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('7000002', 5)],
  });
  // Another writer holds the branch's stores row.
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>((r) => { held = r; });
  const holder = sql.begin(async (tx) => {
    await tx`select id from stores where chain_id = ${chain.id} and store_code = '211' for update`;
    held();
    await new Promise<void>((r) => { release = r; });
  });
  await holding;
  try {
    const started = Date.now();
    await assert.rejects(
      writeBranchFull(sql, {
        chainId: chain.id, storeCode: '211', file: 'PriceFull1-001-211-20261114-030000.gz', size: '2', modified: 'm2',
        items: [item('7000002', 6)], statementTimeoutMs: 500,
      }),
      (err: any) => err.code === '57014',
    );
    assert.ok(Date.now() - started < 10_000, 'cancelled by the server, not left waiting');
    const idle = await sql`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and state = 'idle in transaction' and pid <> pg_backend_pid()`;
    assert.equal(idle[0].n, 1, 'only the lock holder is left in a transaction');
  } finally {
    release();
    await holder;
  }
});

test('writeBranchDelta upserts only listed rows, advances the cursor, never applies twice', opts, async () => {
  const d1 = 'Price1-001-001-20261113-090000.gz';
  let r = await target.writeBranchDelta({ chainId: chain.id, storeCode: '001', file: d1, items: [item('1000002', 6.5), item('1000009', 3)] });
  assert.equal(r.rowsWritten, 2);
  const rows = await sql`select p.barcode, pr.price::float as price from prices pr join products p on p.id = pr.product_id
    join stores s on s.id = pr.store_id where s.store_code = '001' order by p.barcode`;
  assert.deepEqual(rows.map((x) => [x.barcode, x.price]), [['1000001', 5], ['1000002', 6.5], ['1000009', 3]]);

  r = await target.writeBranchDelta({ chainId: chain.id, storeCode: '001', file: d1, items: [item('1000002', 1)] });
  assert.equal(r.alreadyApplied, true);
  const older = await target.writeBranchDelta({ chainId: chain.id, storeCode: '001', file: 'Price1-001-001-20261113-020000.gz', items: [item('1000002', 1)] });
  assert.equal(older.alreadyApplied, true, 'a file older than the full snapshot is ignored');
  assert.equal((await target.loadStoreStates(chain.id)).get('001')!.lastDeltaTs, '20261113090000');
});

test('recomputeNames picks the shortest name across stores', opts, async () => {
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '003', file: 'PriceFull1-001-003-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('1000001', 4, 'חלב')],
  });
  const [{ id }] = await sql`select id from products where barcode = '1000001'`;
  await target.recomputeNames([id]);
  const [p] = await sql`select name, keywords from products where id = ${id}`;
  assert.equal(p.name, 'חלב');
  assert.ok(p.keywords.includes('מו'));
});

test('concurrent branch writes over overlapping products do not deadlock', opts, async () => {
  const many = (offset: number) => Array.from({ length: 3000 }, (_, i) => item(String(5000000 + ((i * 7 + offset) % 3000)), 1 + (i % 9)));
  const writes = Array.from({ length: 6 }, (_, b) =>
    target.writeBranchFull({
      chainId: chain.id, storeCode: `1${b}0`, file: `PriceFull1-001-1${b}0-20261113-030000.gz`, size: '1', modified: 'm',
      items: many(b * 13),
    }),
  );
  const results = await Promise.all(writes);
  assert.ok(results.every((r) => r.rowsWritten === 3000));
});

test('recomputeNames does not deadlock with a branch write holding the same products', opts, async () => {
  // Ids in the opposite order to barcodes: '6000009' gets the lower id.
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '200', file: 'PriceFull1-001-200-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('6000009', 3)],
  });
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '201', file: 'PriceFull1-001-201-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('6000001', 3)],
  });
  const ids = (await sql`select id from products where barcode in ('6000001', '6000009') order by id`).map((r) => r.id as number);

  // A branch write, as upsertProducts does it: lock the products in barcode
  // order, '6000001' now and '6000009' a moment later, in one transaction.
  let locked!: () => void;
  const firstLockTaken = new Promise<void>((resolve) => { locked = resolve; });
  const branch = sql.begin(async (tx) => {
    await tx`update products set updated_at = now() where barcode = '6000001'`;
    locked();
    await new Promise((r) => setTimeout(r, 500));
    await tx`update products set updated_at = now() where barcode = '6000009'`;
  });
  await firstLockTaken;
  // Meanwhile a finished chain recomputes names for both products.
  const recompute = target.recomputeNames(ids);

  const [b, r] = await Promise.allSettled([branch, recompute]);
  assert.equal(b.status, 'fulfilled', b.status === 'rejected' ? String(b.reason) : '');
  assert.equal(r.status, 'fulfilled', r.status === 'rejected' ? String(r.reason) : '');
});

test('writing the same products again leaves their rows untouched', opts, async () => {
  const items = [item('8000001', 5, 'קפה'), item('8000002', 6, 'תה')];
  const write = (code: string, size: string) => target.writeBranchFull({
    chainId: chain.id, storeCode: code, file: `PriceFull1-001-${code}-20261113-030000.gz`, size, modified: 'm', items,
  });
  await write('220', '1');
  const ids = (await sql`select id from products where barcode in ('8000001', '8000002') order by id`).map((r) => r.id as number);
  await target.recomputeNames(ids);
  const versions = async () =>
    (await sql`select barcode, xmin::text as v from products where barcode in ('8000001', '8000002') order by barcode`)
      .map((r) => `${r.barcode}:${r.v}`);
  const before = await versions();

  // Another branch with the same products, then a recompute: nothing changed.
  const r = await write('221', '1');
  assert.equal(r.rowsWritten, 2, 'prices still written, with the right product ids');
  assert.equal(await target.recomputeNames(ids), 0, 'no product needed a new name');
  assert.deepEqual(await versions(), before, 'no product row was rewritten');
  const priceVersion = async () =>
    (await sql`select pr.xmin::text as v from prices pr join stores s on s.id = pr.store_id
      join products p on p.id = pr.product_id where s.store_code = '221' and p.barcode = '8000001'`)[0].v;
  const priceBefore = await priceVersion();
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '221', file: 'PriceFull1-001-221-20261114-030000.gz', size: '2', modified: 'm2', items,
  });
  assert.equal(await priceVersion(), priceBefore, 'an unchanged price row was not rewritten');

  // A real change is still written.
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '222', file: 'PriceFull1-001-222-20261113-030000.gz', size: '1', modified: 'm',
    items: [{ ...item('8000001', 5, 'קפה'), brand: 'עלית' }],
  });
  const [p] = await sql`select brand from products where barcode = '8000001'`;
  assert.equal(p.brand, 'עלית');
});

test('deleteOrphanProducts removes products no store sells', opts, async () => {
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '230', file: 'PriceFull1-001-230-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('9000001', 5), item('9000002', 6), item('9000003', 7)],
  });
  // The next snapshot drops two of them: their last prices are removed.
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '230', file: 'PriceFull1-001-230-20261114-030000.gz', size: '2', modified: 'm2',
    items: [item('9000001', 5)],
  });
  await sql`update products set departments = array['dairy'] where barcode = '9000003'`;

  const deleted = await deleteOrphanProducts(sql, 1);
  assert.ok(deleted >= 1);
  const left = (await sql`select barcode from products where barcode like '900000%' order by barcode`).map((r) => r.barcode);
  assert.deepEqual(left, ['9000001'], 'still sold: kept; no longer sold: deleted, departments or not');
  const orphans = await sql`select count(*)::int as n from products p
    where not exists (select 1 from prices pr where pr.product_id = p.id)`;
  assert.equal(orphans[0].n, 0, 'batches continue until none are left');
});

test('deleteClosedStores deletes branches missing from the listings, with their prices', opts, async () => {
  const closedChain = { id: 'closing_chain', nameHe: 'סגירות', username: 'closing' };
  await target.upsertChain(closedChain);
  const codes = Array.from({ length: 10 }, (_, i) => String(300 + i));
  for (const code of codes) {
    await target.writeBranchFull({
      chainId: closedChain.id, storeCode: code, file: `PriceFull1-001-${code}-20261113-030000.gz`, size: '1', modified: 'm',
      items: [item('9100001', 5)],
    });
  }
  // One branch closed: it's in neither listing.
  const r = await deleteClosedStores(sql, closedChain.id, codes.filter((c) => c !== '305'));
  assert.deepEqual(r, { deleted: ['305'] });
  const left = (await sql`select store_code from stores where chain_id = ${closedChain.id} order by store_code`).map((x) => x.store_code);
  assert.deepEqual(left, codes.filter((c) => c !== '305'));
  const prices = await sql`select count(*)::int as n from prices pr join stores s on s.id = pr.store_id where s.chain_id = ${closedChain.id}`;
  assert.equal(prices[0].n, 9, 'its prices went with it');

  // A listing missing most branches looks broken: nothing is deleted.
  const refused = await deleteClosedStores(sql, closedChain.id, ['300']);
  assert.deepEqual(refused.deleted, []);
  assert.match(refused.refused ?? '', /8 of 9 branches/);
  assert.deepEqual((await deleteClosedStores(sql, closedChain.id, [])).deleted, []);
  assert.equal((await sql`select count(*)::int as n from stores where chain_id = ${closedChain.id}`)[0].n, 9);
});

test('recomputeNames does not deadlock with a branch price write referencing the same products', opts, async () => {
  // Two products; ids opposite to barcode order doesn't matter here: what
  // matters is that a price insert takes a FOR KEY SHARE lock on each product
  // it references, in the file's order, not barcode order.
  await target.writeBranchFull({
    chainId: chain.id, storeCode: '250', file: 'PriceFull1-001-250-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('9300001', 3), item('9300009', 3)],
  });
  const products = await sql`select id, barcode from products where barcode in ('9300001', '9300009') order by barcode`;
  const [low, high] = products.map((p) => p.id as number);
  await target.ensureStores(chain.id, ['251']);
  const [{ id: storeId }] = await sql`select id from stores where chain_id = ${chain.id} and store_code = '251'`;

  // A branch's price transaction: references the higher barcode first, then
  // the lower one a moment later (key-share locks in file order).
  let locked!: () => void;
  const firstLockTaken = new Promise<void>((resolve) => { locked = resolve; });
  const branch = sql.begin(async (tx) => {
    await tx`insert into prices (product_id, store_id, item_name, price) values (${high}, ${storeId}, 'x', 1)`;
    locked();
    await new Promise((r) => setTimeout(r, 500));
    await tx`insert into prices (product_id, store_id, item_name, price) values (${low}, ${storeId}, 'x', 1)`;
  });
  await firstLockTaken;
  const recompute = target.recomputeNames([low, high]);

  const [b, r] = await Promise.allSettled([branch, recompute]);
  assert.equal(b.status, 'fulfilled', b.status === 'rejected' ? String(b.reason) : '');
  assert.equal(r.status, 'fulfilled', r.status === 'rejected' ? String(r.reason) : '');
});

test('writeBranchChanges applies a difference only on top of the expected state', opts, async () => {
  const full = await target.writeBranchFull({
    chainId: chain.id, storeCode: '260', file: 'PriceFull1-001-260-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('9400001', 5), item('9400002', 6), item('9400003', 7)], contentHash: 'h1',
  });
  const ids = full.barcodeToId!;
  assert.equal(ids.size, 3);
  const state = async () => (await target.loadStoreStates(chain.id)).get('260')!;
  const prices = async () =>
    Object.fromEntries(
      (await sql<{ barcode: string; price: string }[]>`
        select p.barcode, pr.price from prices pr join products p on p.id = pr.product_id
        join stores s on s.id = pr.store_id where s.chain_id = ${chain.id} and s.store_code = '260'
      `).map((r) => [r.barcode, Number(r.price)]),
    );

  const change = {
    chainId: chain.id, storeCode: '260', kind: 'full' as const,
    file: 'PriceFull1-001-260-20261114-030000.gz', size: '2', modified: 'm2',
    newHash: 'h2',
    products: [item('9400004', 9)],
    prices: [item('9400002', 6.5), item('9400004', 9)],
    knownIds: ids,
    deleteProductIds: [ids.get('9400003')!],
  };
  const refused = await target.writeBranchChanges({ ...change, baseHash: 'other' });
  assert.equal(refused.applied, false, 'stored hash is h1: nothing written');
  assert.equal((await state()).lastPriceFile, 'PriceFull1-001-260-20261113-030000.gz');
  assert.deepEqual(await prices(), { '9400001': 5, '9400002': 6, '9400003': 7 });

  const r = await target.writeBranchChanges({ ...change, baseHash: 'h1' });
  assert.equal(r.applied, true);
  assert.equal(r.rowsWritten, 2);
  assert.equal(r.rowsDeleted, 1);
  assert.ok(r.barcodeToId!.get('9400004'));
  assert.deepEqual(await prices(), { '9400001': 5, '9400002': 6.5, '9400004': 9 });
  const s = await state();
  assert.equal(s.lastPriceFile, change.file);
  assert.equal(s.lastPriceSize, '2');
  assert.equal(s.lastDeltaTs, '20261114030000');
  assert.equal(s.lastPriceHash, 'h2');

  // A delta by difference moves the cursor and the hash.
  const d = await target.writeBranchChanges({
    chainId: chain.id, storeCode: '260', kind: 'delta', file: 'Price1-001-260-20261114-090000.gz',
    baseHash: 'h2', newHash: 'h3', products: [], prices: [item('9400001', 4)], knownIds: r.barcodeToId!, deleteProductIds: [],
  });
  assert.equal(d.applied, true);
  assert.equal((await prices())['9400001'], 4);
  assert.equal((await state()).lastDeltaTs, '20261114090000');
  assert.equal((await state()).lastPriceHash, 'h3');
  const again = await target.writeBranchChanges({
    chainId: chain.id, storeCode: '260', kind: 'delta', file: 'Price1-001-260-20261114-090000.gz',
    baseHash: 'h3', newHash: 'h4', products: [], prices: [item('9400001', 1)], knownIds: r.barcodeToId!, deleteProductIds: [],
  });
  assert.equal(again.alreadyApplied, true);
  assert.equal((await prices())['9400001'], 4);

  // A delta written the old way leaves the state unknown.
  await target.writeBranchDelta({ chainId: chain.id, storeCode: '260', file: 'Price1-001-260-20261114-100000.gz', items: [item('9400001', 3)] });
  assert.equal((await state()).lastPriceHash, null);
});

test('writeBranchChanges with a product id that no longer exists is not applied', opts, async () => {
  const full = await target.writeBranchFull({
    chainId: chain.id, storeCode: '261', file: 'PriceFull1-001-261-20261113-030000.gz', size: '1', modified: 'm',
    items: [item('9410001', 5)], contentHash: 'k1',
  });
  const r = await target.writeBranchChanges({
    chainId: chain.id, storeCode: '261', kind: 'full', file: 'PriceFull1-001-261-20261114-030000.gz', size: '2', modified: 'm2',
    baseHash: 'k1', newHash: 'k2', products: [],
    prices: [item('9419999', 3)],
    knownIds: new Map([...full.barcodeToId!, ['9419999', 2_000_000_000]]),
    deleteProductIds: [],
  });
  assert.equal(r.applied, false);
  assert.equal((await target.loadStoreStates(chain.id)).get('261')!.lastPriceHash, 'k1');
});

test('loadCatalogStats counts products per chain and across chains', opts, async () => {
  await sql`truncate prices, products, stores, chains restart identity cascade`;
  const write = (chainId: string, storeCode: string, codes: string[], ts: string) =>
    target.writeBranchFull({
      chainId, storeCode, file: `PriceFull1-001-${storeCode}-${ts}.gz`, size: '1', modified: 'm', items: codes.map((c) => item(c, 5)),
    });
  assert.deepEqual(await target.catalogStats(), { chains: [], branches: 0, pricedBranches: 0, products: 0, prices: 0, spread: [] });

  await target.upsertChain({ id: 'a', nameHe: 'רשת א', username: 'a' });
  await target.upsertChain({ id: 'b', nameHe: 'רשת ב', username: 'b' });
  await write('a', '001', ['1000001', '1000002'], '20261113-030000');
  await write('a', '002', ['1000001', '1000003'], '20261114-030000');
  await write('b', '001', ['1000001'], '20261112-030000');
  await target.ensureStores('b', ['002']); // listed, no prices yet

  assert.deepEqual(await target.catalogStats(), {
    chains: [
      { id: 'a', name: 'רשת א', branches: 2, pricedBranches: 2, products: 3, onlyHere: 2, prices: 4, newestFile: '20261114030000' },
      { id: 'b', name: 'רשת ב', branches: 2, pricedBranches: 1, products: 1, onlyHere: 0, prices: 1, newestFile: '20261112030000' },
    ],
    branches: 4,
    pricedBranches: 3,
    products: 3,
    prices: 5,
    spread: [2, 1],
  });
});
