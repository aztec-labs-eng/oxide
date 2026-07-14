import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { SerialQueue } from '@aztec/foundation/queue';

import { type DiscoveryCursor, type JobStatus, type WithdrawalJob, portalId } from './types.js';

export interface JobQuery {
  portal?: EthAddress;
  statuses?: JobStatus[];
  fromBlock?: BlockNumber;
  toBlock?: BlockNumber;
}

export type NewWithdrawalJob = Omit<WithdrawalJob, 'id' | 'status' | 'updatedAt' | 'retries'>;

// Most recent cursors retained for restart re-org validation; older ones are evicted.
export const MAX_CURSOR_HISTORY = 50;

export interface WithdrawalJobStore {
  // Persist a checkpoint's jobs and append `cursor` to the discovery history in one atomic step. Called once per
  // checkpoint; `jobs` may be empty (a checkpoint with no withdrawals still records the cursor).
  addJobs(cursor: DiscoveryCursor, jobs: NewWithdrawalJob[], throwIfExists?: boolean): Promise<void>;
  getJobs(query?: JobQuery): Promise<WithdrawalJob[]>;
  // Count matching jobs without materializing them.
  countJobs(query?: JobQuery): Promise<number>;
  // Status transitions. Does not touch the cursor history.
  updateJobs(jobs: WithdrawalJob[], throwIfMissing?: boolean): Promise<void>;
  // Consumed/orphaned removals. Does not touch the cursor history.
  deleteJobs(jobs: WithdrawalJob[], throwIfMissing?: boolean): Promise<void>;
  // Re-org handling, atomic: delete jobs and cursor-history entries beyond the cursor's checkpoint; if the
  // remaining history is empty or its latest is below that checkpoint, record `cursor` as the rollback point.
  pruneJobs(cursor: DiscoveryCursor): Promise<void>;
  // Latest cursor by checkpoint number, or undefined on a fresh store.
  getCursor(): Promise<DiscoveryCursor | undefined>;
  // Full retained history, newest first. Used only for restart re-org validation.
  getCursors(): Promise<DiscoveryCursor[]>;
}

function jobId(job: NewWithdrawalJob): string {
  // Each message can only be withdrawn/consumed once => only one job per message.
  return `${portalId(job.portal.l1Portal)}:${job.tx.txHash}:${job.message.withdrawalIndex}`;
}

export function matchesQuery(job: WithdrawalJob, query: JobQuery): boolean {
  if (query.portal && !job.portal.l1Portal.equals(query.portal)) {
    return false;
  }
  if (query.statuses && !query.statuses.includes(job.status)) {
    return false;
  }
  if (query.fromBlock !== undefined && job.tx.blockNumber < query.fromBlock) {
    return false;
  }
  if (query.toBlock !== undefined && job.tx.blockNumber > query.toBlock) {
    return false;
  }
  return true;
}

export class InMemoryWithdrawalJobStore implements WithdrawalJobStore {
  private readonly jobs = new Map<string, WithdrawalJob>();
  private readonly queue = new SerialQueue();
  // Oldest-first; the last entry is the latest cursor.
  private cursors: DiscoveryCursor[] = [];

  constructor() {
    this.queue.start();
  }

  getCursor(): Promise<DiscoveryCursor | undefined> {
    return this.queue.put(() => (this.cursors.length === 0 ? undefined : this.cursors[this.cursors.length - 1]));
  }

  getCursors(): Promise<DiscoveryCursor[]> {
    return this.queue.put(() => [...this.cursors].reverse());
  }

  addJobs(cursor: DiscoveryCursor, jobs: NewWithdrawalJob[], throwIfExists = false): Promise<void> {
    return this.queue.put(() => {
      const ids = jobs.map(job => jobId(job));
      if (throwIfExists) {
        const existingId = ids.find(id => this.jobs.has(id));
        if (existingId) {
          throw new Error(`Job to be added already exist: ${existingId}`);
        }
        if (ids.length !== new Set(ids).size) {
          throw new Error('Duplicate jobs to be added');
        }
      }

      const updatedAt = Date.now();
      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        const id = ids[i];
        // If throwIfExists is false, override the job if it already exists.
        this.jobs.set(id, { ...job, id, status: 'discovered', updatedAt, retries: 0 });
      }
      this.recordCursor(cursor);
    });
  }

  pruneJobs(cursor: DiscoveryCursor): Promise<void> {
    return this.queue.put(() => {
      for (const [id, job] of this.jobs) {
        if (job.tx.checkpointNumber > cursor.checkpointNumber) {
          this.jobs.delete(id);
        }
      }
      this.cursors = this.cursors.filter(c => c.checkpointNumber <= cursor.checkpointNumber);
      const latest = this.cursors[this.cursors.length - 1];
      if (latest === undefined || latest.checkpointNumber < cursor.checkpointNumber) {
        this.recordCursor(cursor);
      }
    });
  }

  getJobs(query: JobQuery = {}): Promise<WithdrawalJob[]> {
    return this.queue.put(() => {
      const result: WithdrawalJob[] = [];
      for (const job of this.jobs.values()) {
        if (matchesQuery(job, query)) {
          result.push({ ...job });
        }
      }
      return result;
    });
  }

  countJobs(query: JobQuery = {}): Promise<number> {
    return this.queue.put(() => {
      let count = 0;
      for (const job of this.jobs.values()) {
        if (matchesQuery(job, query)) {
          count++;
        }
      }
      return count;
    });
  }

  updateJobs(jobs: Omit<WithdrawalJob, 'updatedAt'>[], throwIfMissing = false): Promise<void> {
    return this.queue.put(() => {
      if (throwIfMissing && jobs.some(job => !this.jobs.has(job.id))) {
        throw new Error(`Job to be updated not found: ${jobs.find(job => !this.jobs.has(job.id))?.id}`);
      }

      const updatedAt = Date.now();
      for (const job of jobs) {
        if (this.jobs.has(job.id)) {
          this.jobs.set(job.id, { ...job, updatedAt } as WithdrawalJob);
        }
      }
    });
  }

  deleteJobs(jobs: WithdrawalJob[], throwIfMissing = false): Promise<void> {
    return this.queue.put(() => {
      if (throwIfMissing && jobs.some(job => !this.jobs.has(job.id))) {
        throw new Error(`Job to be deleted not found: ${jobs.find(job => !this.jobs.has(job.id))?.id}`);
      }

      for (const job of jobs) {
        this.jobs.delete(job.id);
      }
    });
  }

  // Append newest and evict the oldest once the bound is reached.
  private recordCursor(cursor: DiscoveryCursor): void {
    this.cursors.push(cursor);
    if (this.cursors.length > MAX_CURSOR_HISTORY) {
      this.cursors.splice(0, this.cursors.length - MAX_CURSOR_HISTORY);
    }
  }
}
