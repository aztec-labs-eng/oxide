import { BlockNumber } from '@aztec/foundation/branded-types';
import { Logger, createLogger } from '@aztec/foundation/log';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { AztecNode } from '@aztec/stdlib/interfaces/client';
import {
  L2ToL1MembershipWitness,
  computeL2ToL1MembershipWitness,
  getL2ToL1MessageLeafId,
} from '@aztec/stdlib/messaging';

import {
  Binding,
  BuildProcessDataResult,
  DecodedMessage,
  ObservedTx,
  PortalAdaptor,
  PortalConfig,
  PortalContext,
  WithdrawalJob,
  portalId,
} from './types.js';
import { NewWithdrawalJob, WithdrawalJobStore } from './withdrawal_job_store.js';

export interface PortalJobBuilderOptions {
  binding: Binding;
  node: AztecNode;
  portals: PortalConfig[];
  store: WithdrawalJobStore;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/** Discovers Portal-specific withdrawal messages and builds withdrawal jobs. */
export class PortalJobBuilder {
  private readonly adaptors = new Map<string, PortalAdaptor>();
  private readonly log: Logger;

  constructor(private readonly options: PortalJobBuilderOptions) {
    for (const { context, adaptor } of options.portals) {
      this.adaptors.set(portalId(context.l1Portal), adaptor);
    }

    this.log = options.log ?? createLogger('atlatl:portal-job-builder');
  }

  async discoverJobs(blockNumber: BlockNumber, txs: ObservedTx[]): Promise<void> {
    const existingJobs = await this.options.store.getJobs({ fromBlock: blockNumber, toBlock: blockNumber });
    if (existingJobs.length > 0) {
      this.log.debug(`Jobs already discovered for block ${blockNumber}`);
      return;
    }

    try {
      const jobs: NewWithdrawalJob[] = [];
      for (const tx of txs) {
        await Promise.all(
          this.options.portals.map(async ({ context, adaptor }) => {
            const decodedMessages = await this.tryDecodeMessages(context, adaptor, tx);
            if (decodedMessages.length) {
              const newJobs = decodedMessages.map(decoded => {
                const messageHash = computeL2ToL1MessageHash({
                  l2Sender: context.l2Portal,
                  l1Recipient: context.l1Portal,
                  content: decoded.content,
                  rollupVersion: this.options.binding.rollupVersion,
                  chainId: this.options.binding.chainId,
                });

                return {
                  portal: context,
                  tx: {
                    epochNumber: tx.epochNumber,
                    checkpointNumber: tx.checkpointNumber,
                    blockNumber: tx.blockNumber,
                    txHash: tx.txEffect.txHash,
                  },
                  message: {
                    ...decoded,
                    messageHash,
                  },
                };
              });
              jobs.push(...newJobs.filter(j => j !== undefined));
            }
          }),
        );
      }
      if (jobs.length > 0) {
        await this.options.store.addJobs(jobs, /* throwIfExists */ true);
      }
    } catch (error) {
      this.log.error(`Error discovering jobs: ${error}`);
      if (this.options.onError) {
        await this.options.onError(error);
      } else {
        throw error;
      }
    }
  }

  private async tryDecodeMessages(
    context: PortalContext,
    adaptor: PortalAdaptor,
    tx: ObservedTx,
  ): Promise<DecodedMessage[]> {
    try {
      return await adaptor.decodeMessages(tx, context);
    } catch (error) {
      this.log.debug(`Error decoding messages: ${error}`);
      // `decodeMessages` should only inspect data already contained in the observed tx plus static portal config.
      // Throwing means this adaptor rejects the tx/messages permanently and a retry is not necessary.
      return [];
    }
  }

  async processDiscovered(): Promise<void> {
    // When new blocks are added, re-process discovered jobs that previously couldn't be marked as proven because the
    // adaptor returned a 'retry' status.
    const lastProvenBlock = await this.options.node.getProvenBlockNumber();
    const jobs = await this.options.store.getJobs({ toBlock: lastProvenBlock, statuses: ['discovered'] });
    if (jobs.length === 0) {
      return;
    }

    await this.processProven({ toBlock: lastProvenBlock });
  }

  async processProven({ toBlock }: { toBlock: BlockNumber }): Promise<void> {
    const jobs = await this.options.store.getJobs({ toBlock, statuses: ['discovered'] });
    if (jobs.length === 0) {
      return;
    }

    const keptJobs: WithdrawalJob[] = [];
    const failedJobs: WithdrawalJob[] = [];

    await Promise.all(
      jobs.map(async job => {
        // Jobs that are either proven or require a retry are kept.
        const keptJob = await this.tryBuildProvenJob(job);
        if (!keptJob) {
          failedJobs.push(job);
        } else {
          keptJobs.push(keptJob);
        }
      }),
    );

    await this.options.store.updateJobs(keptJobs);
    await this.options.store.deleteJobs(failedJobs);
  }

  private async tryBuildProvenJob(job: WithdrawalJob): Promise<WithdrawalJob | undefined> {
    const adaptor = this.adaptors.get(portalId(job.portal.l1Portal))!;

    let membershipWitness: L2ToL1MembershipWitness | undefined;
    let buildResult: BuildProcessDataResult;
    try {
      membershipWitness = await computeL2ToL1MembershipWitness(
        this.options.node,
        job.message.messageHash,
        job.tx.txHash,
      );

      if (!membershipWitness) {
        this.log.error(
          `Membership witness not found for proven tx ${job.tx.txHash}, withdrawal index ${job.message.withdrawalIndex}`,
        );
        // The membership witness is undefined if the message doesn't exist in the tree.
        // Return undefined to delete the job from the store.
        return undefined;
      }

      buildResult = await adaptor.buildProcessData(job.tx, job.message.withdrawalIndex, job.portal);
    } catch (error) {
      this.log.error(`Error creating proven job ${job.id}: ${error}`);
      // If an error occurs while computing the membership witness, or if the adaptor throws (rather than returning an
      // error status), it is most likely due to a network issue or other unexpected error. In this case, keep the job
      // for a retry.
      // TODO: Add a maximum number of retry attempts.
      return job;
    }

    if (buildResult.status === 'error') {
      // If the process data can't be built, return undefined. The job should be deleted from the store.
      this.log.error(`Error building process data for job ${job.id}: ${buildResult.reason}`);
      return undefined;
    }
    if (buildResult.status === 'retry') {
      this.log.info(`Job ${job.id} requires a retry: ${buildResult.reason}`);
      // TODO: Add a maximum number of retry attempts.
      return job;
    }

    const leafId = getL2ToL1MessageLeafId(membershipWitness);

    const message = {
      ...job.message,
      leafId,
      membershipWitness,
    };
    return {
      ...job,
      processData: buildResult.processData,
      operationGas: buildResult.operationGas,
      message,
      status: 'proven',
    };
  }

  async processPruned(blockNumber: BlockNumber): Promise<void> {
    const jobs = await this.options.store.getJobs({ fromBlock: BlockNumber(blockNumber + 1) });
    if (jobs.length === 0) {
      return;
    }

    await this.options.store.deleteJobs(jobs);
  }
}
