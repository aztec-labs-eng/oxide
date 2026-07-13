import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { SerialQueue } from '@aztec/foundation/queue';

import { type JobStatus, type WithdrawalJob, portalId } from './types.js';

export interface JobQuery {
  portal?: EthAddress;
  statuses?: JobStatus[];
  fromBlock?: BlockNumber;
  toBlock?: BlockNumber;
}

export type NewWithdrawalJob = Omit<WithdrawalJob, 'id' | 'status' | 'updatedAt' | 'retries'>;

export interface WithdrawalJobStore {
  addJobs(jobs: NewWithdrawalJob[], throwIfExists?: boolean): Promise<void>;
  getJobs(query?: JobQuery): Promise<WithdrawalJob[]>;
  updateJobs(jobs: WithdrawalJob[], throwIfMissing?: boolean): Promise<void>;
  deleteJobs(jobs: WithdrawalJob[], throwIfMissing?: boolean): Promise<void>;
}

function jobId(job: NewWithdrawalJob): string {
  // Each message can only be withdrawn/consumed once => only one job per message.
  return `${portalId(job.portal.l1Portal)}:${job.tx.txHash}:${job.message.withdrawalIndex}`;
}

export class InMemoryWithdrawalJobStore implements WithdrawalJobStore {
  private readonly jobs = new Map<string, WithdrawalJob>();
  private readonly queue = new SerialQueue();

  constructor() {
    this.queue.start();
  }

  addJobs(jobs: NewWithdrawalJob[], throwIfExists = false): Promise<void> {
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
    });
  }

  getJobs(query: JobQuery = {}): Promise<WithdrawalJob[]> {
    return this.queue.put(() => {
      const result: WithdrawalJob[] = [];
      const statuses = query.statuses ? new Set(query.statuses) : undefined;
      for (const job of this.jobs.values()) {
        if (query.portal && !job.portal.l1Portal.equals(query.portal)) {
          continue;
        }
        if (statuses && !statuses.has(job.status)) {
          continue;
        }
        if (query.fromBlock !== undefined && job.tx.blockNumber < query.fromBlock) {
          continue;
        }
        if (query.toBlock !== undefined && job.tx.blockNumber > query.toBlock) {
          continue;
        }
        result.push({ ...job });
      }
      return result;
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
}
