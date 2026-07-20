import { OutboxContract } from '@aztec/ethereum/contracts';
import { type L1TxRequest, L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData } from 'viem';

import { QueuedL1TxUtils } from '../queued_l1_tx_utils.js';
import { computeSafeGasPriceWei } from '../subsidy_model.js';
import { CandidateWithdrawalJob, PortalConfig, ProvenWithdrawalJob, WithdrawalJob, portalId } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface BatchPublisherOptions {
  store: WithdrawalJobStore;
  pool: PoolContract;
  outbox: OutboxContract;
  portals: PortalConfig[];
  allowSkip: boolean;
  l1TxUtils: L1TxUtils;
  defaultMinWithdrawalReward: bigint;
  defaultMinBatchReward: bigint;
  maxRetries: number;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

export class BatchPublisher {
  private publishQueue = new SerialQueue();
  private readonly floorsByPortal = new Map<string, { perOp: bigint; batch: bigint }>();
  private readonly subsidyModelByPortal = new Map<string, PortalConfig['subsidyModel']>();
  private readonly log: Logger;

  constructor(private readonly options: BatchPublisherOptions) {
    for (const { context, policy, subsidyModel } of options.portals) {
      this.floorsByPortal.set(portalId(context.l1Portal), {
        perOp: policy?.minWithdrawalReward ?? options.defaultMinWithdrawalReward,
        batch: policy?.minBatchReward ?? options.defaultMinBatchReward,
      });
      this.subsidyModelByPortal.set(portalId(context.l1Portal), subsidyModel);
    }

    this.log = options.log ?? createLogger('atlatl:batch-publisher');
  }

  start(): void {
    this.publishQueue.start();
  }

  addBatch(batch: CandidateWithdrawalJob[], reassess: () => Promise<boolean>): void {
    this.publishQueue
      .put(() => this.publishBatch(batch, reassess))
      .catch(error => {
        console.error('Error publishing batch', error);
      });
  }

  async stop() {
    await this.publishQueue.cancel();
  }

  private async publishBatch(batch: CandidateWithdrawalJob[], reassess: () => Promise<boolean>): Promise<void> {
    if (batch.length === 0) {
      return;
    }

    try {
      if (await this.isBatchStale(batch)) {
        this.log.warn('Skipping batch: some jobs are no longer candidates');
        return;
      }

      const { l1Portal, subsidyManager } = batch[0].portal;
      const floors = this.floorsByPortal.get(portalId(l1Portal))!;
      const withdrawals = batch.map(toWithdrawalRequest);
      const args = [l1Portal.toString(), subsidyManager.toString(), withdrawals, floors] as const;

      const contract = this.options.pool.getContract();
      const account = this.options.l1TxUtils.getSenderAddress().toString();

      // Simulate first so a batch that would revert outright fails before we spend gas.
      let data: Hex;
      if (this.options.allowSkip) {
        await contract.simulate.processWithdrawalsAllowingSkip(args, { account });
        data = encodeFunctionData({ abi: PoolAbi, functionName: 'processWithdrawalsAllowingSkip', args });
      } else {
        await contract.simulate.processWithdrawals(args, { account });
        data = encodeFunctionData({ abi: PoolAbi, functionName: 'processWithdrawals', args });
      }

      // Final economic gate: a batch can sit in the queue behind other portals' submissions long enough for
      // the price to move, so re-check profitability against current prices just before spending gas. If it no
      // longer clears, skip the send.
      if (!(await reassess())) {
        this.log.warn('Skipping batch: no longer profitable at submission time');
        return;
      }

      await this.send({ to: this.options.pool.address.toString(), data }, l1Portal);
    } catch (error) {
      this.log.error(`Error publishing batch: ${error}`);
      await this.options.onError?.(error);
    } finally {
      // Reconcile the batch against Outbox consumption.
      const toDelete: CandidateWithdrawalJob[] = [];
      const toUpdate: WithdrawalJob[] = [];
      for (const job of batch) {
        // Withdrawals that actually consumed are done: hard-deleted, since the Outbox record is now the source of
        // truth and the job can never be resubmitted.
        if (await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId)) {
          toDelete.push(job);
          continue;
        }
        // The rest either were skipped (a per-op revert) or never landed. Mark them 'retrying' unless they have
        // exhausted their retry budget.
        const retries = job.retries + 1;
        if (retries > this.options.maxRetries) {
          const failureReason = `after ${job.retries} submission retries`;
          const error = new Error(`Failing job ${job.id}: ${failureReason}`);
          this.log.error(error.message);
          await this.options.onError?.(error);
          toUpdate.push({ ...job, status: 'failed', failureReason });
        } else {
          toUpdate.push({ ...job, status: 'retrying', retries });
        }
      }
      await this.options.store.deleteJobs(toDelete);
      await this.options.store.updateJobs(toUpdate);
    }
  }

  /**
   * Reads the subsidy model's gas-price ceiling and tip reimbursement cap, and sends the batch at the highest `maxFeePerGas`
   * that still clears the model's profit floor. The priority fee is clamped to the model's tip reimbursement cap.
   */
  private async send(request: L1TxRequest, l1Portal: PortalConfig['context']['l1Portal']): Promise<void> {
    const { l1TxUtils } = this.options;
    if (!(l1TxUtils instanceof QueuedL1TxUtils)) {
      await l1TxUtils.sendAndMonitorTransaction(request);
      return;
    }

    const subsidyModel = this.subsidyModelByPortal.get(portalId(l1Portal));
    const network = await l1TxUtils.getGasPrice();
    const maxFeePerGas = computeSafeGasPriceWei({
      networkGasPriceWei: network.maxFeePerGas,
      maxGasPriceWei: await subsidyModel?.getMaxGasPriceWei?.(),
    });
    const tipCap = await subsidyModel?.getMaxPriorityFeeWei?.();
    const maxPriorityFeePerGas =
      tipCap !== undefined && tipCap < network.maxPriorityFeePerGas ? tipCap : network.maxPriorityFeePerGas;
    await l1TxUtils.sendAndMonitorTransactionWithGasPrice(request, undefined, { maxFeePerGas, maxPriorityFeePerGas });
  }

  // A batch is stale if any of its jobs is no longer a candidate in the store (e.g. removed by a re-org).
  private async isBatchStale(batch: CandidateWithdrawalJob[]): Promise<boolean> {
    const portal = batch[0].portal;
    const candidateJobs = await this.options.store.getJobs({ portal: portal.l1Portal, statuses: ['candidate'] });
    const candidateIds = new Set(candidateJobs.map(job => job.id));
    return batch.some(job => !candidateIds.has(job.id));
  }
}

export function toWithdrawalRequest(job: ProvenWithdrawalJob | CandidateWithdrawalJob) {
  return {
    processData: job.processData!,
    subsidyContext: toRewardContextArgs({
      operationSelector: job.message.operationSelector,
      epochNumber: job.tx.epochNumber,
      checkpointNumber: job.message.rewardCheckpointNumber ?? job.tx.checkpointNumber,
      messageLeafIndex: job.message.membershipWitness.leafIndex,
      pathLength: BigInt(job.message.membershipWitness.siblingPath.pathSize),
      tip: job.message.processorTip,
      policyData: job.message.policyData,
    }),
  };
}
