import type postgres from 'postgres';

// ─── Catalog totals (v2 Postgres) ─────────────────────────────────────────────
//
// The numbers on the sync dashboard's Catalog screen. They need one pass over
// the whole prices table, so callers should cache the result (see
// sync-service/src/catalogStats.ts) rather than query it per request.

/** Runs its queries in one transaction, so it needs a client, not a transaction. */
type StatsDb = Pick<postgres.Sql<{}>, 'begin'>;

export interface ChainStats {
  id: string;
  name: string;
  /** Branches the chain lists, and how many of them have any prices. */
  branches: number;
  pricedBranches: number;
  /** Different products sold in at least one of the chain's branches. */
  products: number;
  /** Products that no other chain sells. */
  onlyHere: number;
  /** Product prices, one per product per branch. */
  prices: number;
  /** Timestamp of the newest price file applied (YYYYMMDDHHMMSS, Israel time). */
  newestFile: string | null;
}

export interface CatalogStats {
  chains: ChainStats[];
  branches: number;
  pricedBranches: number;
  products: number;
  prices: number;
  /** spread[i]: how many products are sold by exactly i + 1 chains. */
  spread: number[];
}

export async function loadCatalogStats(db: StatsDb, statementTimeoutMs = 60_000): Promise<CatalogStats> {
  // One snapshot for both queries, so the totals agree with each other even
  // while a sync is writing.
  const [chainRows, groups] = await db.begin('isolation level repeatable read read only', async (tx) => {
    await tx`select set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`;
    const c = await tx<{ id: string; name: string; branches: number; priced: number; newest: string | null }[]>`
      select c.id, c.name_he as name,
        count(s.id)::int as branches,
        (count(s.id) filter (where exists (select 1 from prices p where p.store_id = s.id)))::int as priced,
        max(s.last_delta_ts) as newest
      from chains c left join stores s on s.chain_id = c.id
      group by c.id
    `;
    // Every product counted once per chain selling it, grouped by how many
    // chains that is. A handful of rows, and all the other totals follow.
    const g = await tx<{ chain_id: string; chains: number; products: number; prices: number }[]>`
      with per_chain as materialized (
        select pr.product_id, s.chain_id, count(*) as prices
        from prices pr join stores s on s.id = pr.store_id
        group by pr.product_id, s.chain_id
      ), per_product as (
        select product_id, count(*) as chains from per_chain group by product_id
      )
      select pc.chain_id, pp.chains::int as chains, count(*)::int as products, sum(pc.prices)::int as prices
      from per_chain pc join per_product pp using (product_id)
      group by pc.chain_id, pp.chains
    `;
    return [c, g] as const;
  });

  const sum = <T>(rows: readonly T[], value: (row: T) => number) => rows.reduce((total, row) => total + value(row), 0);
  const chains = chainRows
    .map((c): ChainStats => {
      const own = groups.filter((g) => g.chain_id === c.id);
      return {
        id: c.id,
        name: c.name,
        branches: c.branches,
        pricedBranches: c.priced,
        products: sum(own, (g) => g.products),
        onlyHere: sum(own.filter((g) => g.chains === 1), (g) => g.products),
        prices: sum(own, (g) => g.prices),
        newestFile: c.newest || null,
      };
    })
    .sort((a, b) => b.products - a.products || a.id.localeCompare(b.id));
  // A product sold by k chains appears in k groups.
  const spread = chains.map((_, i) => sum(groups.filter((g) => g.chains === i + 1), (g) => g.products) / (i + 1));

  return {
    chains,
    branches: sum(chains, (c) => c.branches),
    pricedBranches: sum(chains, (c) => c.pricedBranches),
    products: sum(spread, (v) => v),
    prices: sum(chains, (c) => c.prices),
    spread,
  };
}
