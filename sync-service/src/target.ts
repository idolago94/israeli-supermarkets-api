import postgres from 'postgres';
import type { ChainConfig } from '../../lib/cerberus';
import { CatalogStats, loadCatalogStats } from '../../lib/catalogStats';
import type { ParsedStore } from '../../lib/stores';
import {
  BranchWriteResult,
  DeltaBranchInput,
  FullBranchInput,
  BranchChangesInput,
  BranchChangesResult,
  ClosedStoresResult,
  deleteClosedStores,
  deleteOrphanProducts,
  ensureStoreRows,
  loadStoreRows,
  recomputeNamesAndKeywords,
  upsertChain,
  writeBranchChanges,
  writeBranchDelta,
  writeBranchFull,
  writeStores,
} from '../../lib/v2Writer';

// ─── Target catalog (v2 Postgres) ──────────────────────────────────────────────
//
// The writes the engine makes, as an interface so tests can use an in-memory
// fake (tests/fakes.ts). The real implementation is lib/v2Writer.ts bound to
// a postgres.js client. Only v2 is written; v1 (Mongo) is out of scope.

export interface StoreState {
  lastPriceFile: string | null;
  lastPriceSize: string | null;
  lastPriceModified: string | null;
  lastDeltaTs: string | null;
  /** Hash of the branch's price state as the service last wrote it; null
   *  when unknown (written another way since). */
  lastPriceHash: string | null;
}

export interface Target {
  upsertChain(chain: ChainConfig): Promise<void>;
  writeStores(chainId: string, stores: ParsedStore[]): Promise<number>;
  ensureStores(chainId: string, storeCodes: string[]): Promise<void>;
  loadStoreStates(chainId: string): Promise<Map<string, StoreState>>;
  /** One branch's PriceFull: products first, then its prices in one transaction. */
  writeBranchFull(input: FullBranchInput): Promise<BranchWriteResult>;
  /** Only what changed since the service's last write of this branch. Not
   *  applied (nothing written) if the stored state hash isn't input.baseHash. */
  writeBranchChanges(input: BranchChangesInput): Promise<BranchChangesResult>;
  /** One branch's Price (delta) file: products first, then its prices in one transaction. */
  writeBranchDelta(input: DeltaBranchInput): Promise<BranchWriteResult>;
  recomputeNames(productIds: number[]): Promise<number>;
  /** Deletes the chain's branches missing from both listings, with their prices. */
  deleteClosedStores(chainId: string, keepCodes: string[]): Promise<ClosedStoresResult>;
  /** Deletes products no store sells any more. Returns how many. */
  deleteOrphanProducts(): Promise<number>;
  /** Totals over the whole catalog. Reads every price row. */
  catalogStats(): Promise<CatalogStats>;
  close(): Promise<void>;
}

export function postgresTarget(connectionString: string): Target {
  // Server-side cap per statement in a branch write: a statement stuck on a
  // lock or slow I/O is cancelled by Postgres instead of holding its locks and
  // connection after the step has timed out. Keep it under the write-db step
  // timeout.
  const statementTimeoutMs = Number(process.env.SYNC_PG_STATEMENT_TIMEOUT_MS || 120_000);
  const sql = postgres(connectionString, {
    // Chains × branch concurrency transactions at once, plus headroom.
    max: Number(process.env.SYNC_PG_POOL_SIZE || 16),
    idle_timeout: 60,
    connect_timeout: 30,
    // Supabase's transaction pooler (port 6543) doesn't support prepared
    // statements; set SYNC_PG_PREPARE=false when pointing at it.
    prepare: process.env.SYNC_PG_PREPARE !== 'false',
    onnotice: () => {},
  });
  return {
    upsertChain: (chain) => upsertChain(sql, chain),
    writeStores: (chainId, stores) => writeStores(sql, chainId, stores),
    ensureStores: (chainId, codes) => ensureStoreRows(sql, chainId, codes),
    loadStoreStates: (chainId) => loadStoreRows(sql, chainId),
    writeBranchFull: (input) => writeBranchFull(sql, { statementTimeoutMs, ...input }),
    writeBranchDelta: (input) => writeBranchDelta(sql, { statementTimeoutMs, ...input }),
    writeBranchChanges: (input) => writeBranchChanges(sql, { statementTimeoutMs, ...input }),
    recomputeNames: (ids) => recomputeNamesAndKeywords(sql, ids),
    deleteClosedStores: (chainId, keepCodes) => deleteClosedStores(sql, chainId, keepCodes),
    deleteOrphanProducts: () => deleteOrphanProducts(sql),
    catalogStats: () => loadCatalogStats(sql, statementTimeoutMs),
    close: () => sql.end({ timeout: 5 }),
  };
}
