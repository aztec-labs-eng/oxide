import { OutboxContract } from '@aztec/ethereum/contracts';
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { OperationExecutorAbi, PoolAbi } from '@oxide/l1-contracts';
import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { encodeFunctionData, getContract, maxUint256 } from 'viem';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import { CandidateWithdrawalJob, PortalConfig, ProvenWithdrawalJob, WithdrawalPolicy, omitUndefined } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';
import { toWithdrawalRequest } from './withdrawal_publisher.js';

export interface ProfitableJobSubmitterOptions {
  portals: PortalConfig[];
  store: WithdrawalJobStore;
  outbox: OutboxContract;
  pool: PoolContract;
  operationExecutor: EthAddress;
  client: ViemClient;
  senderAddress: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  getEffectiveGasPriceWei: () => Promise<bigint>;
  defaultWithdrawalPolicy: WithdrawalPolicy;
  allowUnprofitable: boolean;
  intervalMs: number;
  deferralBackoffMs: number;
  maxRetries: number;
  publisher: { addJob(job: CandidateWithdrawalJob): void };
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/** Selects profitable exits. Each selected job uses one Ethereum transaction. */
export class ProfitableJobSubmitter {
  private readonly loops: RunningPromise[] = [];
  private readonly lastEvaluation = new Map<string, { provenSet: string; until: number }>();
  private readonly log: Logger;

  constructor(private readonly options: ProfitableJobSubmitterOptions) {
    this.log = options.log ?? createLogger('atlatl:withdrawal-job-submitter');
  }

  start(): Promise<void> {
    if (this.loops.length > 0) {
      throw new Error('ProfitableJobSubmitter already started');
    }
    for (const portal of this.options.portals) {
      const loop = new RunningPromise(() => this.pollPortal(portal), this.log, this.options.intervalMs);
      loop.start();
      this.loops.push(loop);
    }
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    await Promise.all(this.loops.map(loop => loop.stop()));
    this.loops.length = 0;
  }

  private async pollPortal(portal: PortalConfig): Promise<void> {
    try {
      const jobs = await this.options.store.getJobs({
        portal: portal.context.l1Portal,
        statuses: ['proven', 'candidate'],
      });
      if (jobs.some(job => job.status === 'candidate')) {
        return;
      }
      const proven = jobs.filter((job): job is ProvenWithdrawalJob => job.status === 'proven');
      if (proven.length === 0) {
        return;
      }

      const provenSet = provenSetKey(proven);
      const key = portal.context.l1Portal.toString();
      const last = this.lastEvaluation.get(key);
      if (last?.provenSet === provenSet && Date.now() < last.until) {
        return;
      }
      this.lastEvaluation.set(key, { provenSet, until: Date.now() + this.options.deferralBackoffMs });
      await this.evaluatePortal(portal, proven);
    } catch (error) {
      this.log.error(`Error polling portal: ${error}`);
      if (this.options.onError) {
        await this.options.onError(error);
      } else {
        throw error;
      }
    }
  }

  private async evaluatePortal(portal: PortalConfig, jobs: ProvenWithdrawalJob[]): Promise<void> {
    const candidates: ProvenWithdrawalJob[] = [];
    const consumed: ProvenWithdrawalJob[] = [];
    for (const job of jobs) {
      if (await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId)) {
        consumed.push(job);
      } else {
        candidates.push(job);
      }
    }
    await this.options.store.deleteJobs(consumed);
    if (candidates.length === 0) {
      return;
    }

    const { profitable, portalFailedJobs, underTippedJobs } = await this.findProfitableJobs(portal, candidates);
    if (underTippedJobs.length > 0) {
      this.log.warn(`Parking ${underTippedJobs.length} exit jobs below the minimum tip`);
      await this.options.store.updateJobs(underTippedJobs.map(job => ({ ...job, status: 'unqualified' as const })));
    }
    if (portalFailedJobs.length > 0) {
      this.log.warn(`Retrying ${portalFailedJobs.length} exit jobs that revert during simulation`);
      await this.options.store.updateJobs(
        portalFailedJobs.map(job => {
          const retries = job.retries + 1;
          return retries > this.options.maxRetries
            ? {
                ...job,
                status: 'failed' as const,
                failureReason: `Portal call reverted after ${job.retries} retries`,
              }
            : { ...job, status: 'retrying' as const, retries };
        }),
      );
    }
    if (profitable.length === 0) {
      return;
    }

    const staged: CandidateWithdrawalJob[] = profitable.map(job => ({ ...job, status: 'candidate' }));
    try {
      await this.options.store.updateJobs(staged, true);
      staged.forEach(job => this.options.publisher.addJob(job));
    } catch (error) {
      this.log.warn(`Could not stage exit jobs. Restoring proven state: ${error}`);
      await this.options.store.updateJobs(profitable, false);
    }
  }

  private async findProfitableJobs(
    { context, policy: portalPolicy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<{
    profitable: ProvenWithdrawalJob[];
    portalFailedJobs: ProvenWithdrawalJob[];
    underTippedJobs: ProvenWithdrawalJob[];
  }> {
    const policy = { ...this.options.defaultWithdrawalPolicy, ...omitUndefined(portalPolicy ?? {}) };
    const underTippedJobs = candidates.filter(job => job.message.processorTip < policy.minWithdrawalTip);
    const eligible = candidates.filter(job => job.message.processorTip >= policy.minWithdrawalTip);
    const executor = getContract({
      address: this.options.operationExecutor.toString(),
      abi: OperationExecutorAbi,
      client: this.options.client,
    });
    const account = this.options.senderAddress.toString();
    const gasPriceWei = await this.options.getEffectiveGasPriceWei();
    const profitable: ProvenWithdrawalJob[] = [];
    const portalFailedJobs: ProvenWithdrawalJob[] = [];

    for (const job of eligible) {
      const relayData = encodeFunctionData({
        abi: PoolAbi,
        functionName: 'relayExit',
        args: [context.l1Portal.toString(), context.subsidyManager.toString(), toWithdrawalRequest(job)],
      });
      const args = [this.options.pool.address.toString(), relayData, context.token.toString(), 0n] as const;
      let reward: bigint;
      try {
        const result = await executor.simulate.execute(args, {
          account,
          gasPrice: gasPriceWei,
          stateOverride: [{ address: account, balance: maxUint256 }],
        });
        reward = result.result;
      } catch {
        portalFailedJobs.push(job);
        continue;
      }

      const totalGas = await executor.estimateGas.execute(args, {
        account,
        gasPrice: gasPriceWei,
        stateOverride: [{ address: account, balance: maxUint256 }],
      });
      if (this.options.allowUnprofitable) {
        profitable.push(job);
        continue;
      }

      const profit = reward - (await this.options.priceOracle.weiToUSD(totalGas * gasPriceWei));
      if (profit >= policy.minWithdrawalProfit && profit * 10_000n >= reward * policy.minWithdrawalProfitMarginBps) {
        profitable.push(job);
      }
    }

    return { profitable, portalFailedJobs, underTippedJobs };
  }
}

function provenSetKey(jobs: ProvenWithdrawalJob[]): string {
  return jobs
    .map(job => job.id)
    .sort()
    .join(',');
}
