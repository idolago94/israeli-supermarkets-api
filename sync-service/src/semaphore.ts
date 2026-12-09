// ─── Semaphore ─────────────────────────────────────────────────────────────────
//
// Lets at most `limit` tasks run at once; the rest wait in FIFO order. Used to
// put every catalog write through a single writer (SYNC_DB_WRITERS, default 1),
// so two writes can never lock rows against each other, while downloading and
// parsing keep running in parallel.

export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(readonly limit: number) {
    if (!(limit >= 1)) throw new Error(`semaphore limit must be at least 1, got ${limit}`);
  }

  /** How many tasks are waiting for a slot. */
  get waiting(): number {
    return this.waiters.length;
  }

  /** Runs `fn` once a slot is free. If `signal` aborts while waiting, gives up
   *  the place in line and rejects with its reason; `fn` never starts. */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const i = this.waiters.indexOf(grant);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(signal!.reason);
      };
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        this.active++;
        resolve();
      };
      this.waiters.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private release(): void {
    this.active--;
    this.waiters.shift()?.();
  }
}
