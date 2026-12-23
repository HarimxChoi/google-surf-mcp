import { createHash, randomUUID } from 'node:crypto';
import type { ResearchSearchFilters } from '../contracts.js';
import { ResearchQueryInterrupted, waitForQuery } from '../queryControl.js';
import { ensureNotAborted } from './common.js';
import { type RetrievalLane } from './types.js';
import { ServiceSources } from './sources.js';

// Database reads of searches: the same read asked twice runs once, and a lane can have a time limit.
export abstract class ServiceSearchReads extends ServiceSources {
  protected async searchRead<T>(key: unknown[], operation: () => Promise<T>, signal?: AbortSignal, coalesce = true): Promise<T> {
    ensureNotAborted(signal);
    const lease = this.searchReadLease.getStore();
    if (lease?.closed) throw new ResearchQueryInterrupted();
    const id = coalesce ? createHash('sha256').update(JSON.stringify(key)).digest('hex') : randomUUID();
    let work = this.searchReads.get(id) as Promise<T> | undefined;
    if (!work) {
      work = Promise.resolve().then(operation);
      this.searchReads.set(id, work);
      // A returned partial response must not release ownership of native reads.
      this.backgroundJobs.add(work);
      const cleanup = () => {
        this.searchReads.delete(id);
        this.backgroundJobs.delete(work!);
      };
      void work.then(cleanup, cleanup);
    }
    if (lease) {
      lease.reads.add(work);
      const settled = () => { lease.reads.delete(work!); };
      void work.then(settled, settled);
    }
    return await waitForQuery(work, signal);
  }

  protected async laneBudget<T>(lane: RetrievalLane, filters: ResearchSearchFilters | undefined,
    operation: () => Promise<T>): Promise<T> {
    const budget = filters?.lane_budget_ms?.[lane];
    if (budget === undefined) return await operation();
    if (!Number.isFinite(budget) || budget < 50 || budget > 300_000) throw new Error('lane_budget_ms must be between 50 and 300000');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`research query ${lane} lane timeout after ${budget}ms`)), budget);
        timer.unref();
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  async withSearchReadLease<T>(operation: () => Promise<T>, release: () => void): Promise<T> {
    const lease = { closed: false, reads: new Set<Promise<unknown>>() };
    return await this.store.withRetrievalReadContext(() => this.searchReadLease.run(lease, async () => {
      try {
        return await operation();
      } finally {
        lease.closed = true;
        // Return the response promptly but retain the broker slot for native work.
        void Promise.allSettled([...lease.reads]).then(release);
      }
    }));
  }
}
