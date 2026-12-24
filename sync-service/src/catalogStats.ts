import type { CatalogStats } from '../../lib/catalogStats';
import { errorMessage } from './errors';
import type { Logger } from './logger';
import type { Repo } from './repo';

// ─── Catalog totals, cached ─────────────────────────────────────────────────────
//
// Counting the catalog reads every price row, so it's done at most once per
// finished run, when someone looks. After a run, the previous totals are
// returned at once while new ones are counted, and a 'catalog' change event
// tells open dashboards when they're ready.

const RETRY_AFTER_MS = 60_000;

export interface CatalogView {
  stats: CatalogStats;
  /** When the totals were counted. */
  at: number;
  /** Newer totals are being counted now. */
  refreshing: boolean;
  /** Why the last recount failed; the totals are then from before it. */
  error: string | null;
}

export class CatalogStatsCache {
  private cached: { stats: CatalogStats; at: number; runId: number } | null = null;
  private inFlight: Promise<void> | null = null;
  private failed: { message: string; at: number } | null = null;

  constructor(
    private readonly load: () => Promise<CatalogStats>,
    private readonly repo: Repo,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<CatalogView> {
    const runId = this.repo.lastRun(['full', 'deltas', 'stores'], ['succeeded', 'partial', 'failed', 'cancelled'])?.id ?? 0;
    if (!this.cached) {
      await this.refresh(runId);
    } else if (this.cached.runId !== runId && !(this.failed && this.now() - this.failed.at < RETRY_AFTER_MS)) {
      this.refresh(runId).catch((err) => this.log.warn('counting the catalog failed', { error: errorMessage(err) }));
    }
    const { stats, at } = this.cached!;
    return { stats, at, refreshing: !!this.inFlight, error: this.failed?.message ?? null };
  }

  private refresh(runId: number): Promise<void> {
    this.inFlight ??= this.load()
      .then(
        (stats) => {
          this.cached = { stats, at: this.now(), runId };
          this.failed = null;
        },
        (err) => {
          this.failed = { message: errorMessage(err), at: this.now() };
          throw err;
        },
      )
      .finally(() => {
        this.inFlight = null;
        // Only new totals: a failure would make open pages ask, and fail, in a loop.
        if (!this.failed) this.repo.bus.emit('change', { kind: 'catalog' });
      });
    return this.inFlight;
  }
}
