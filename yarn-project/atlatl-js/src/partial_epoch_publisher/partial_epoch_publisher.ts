import { RollupContract } from '@aztec/ethereum/contracts';
import { ViemClient } from '@aztec/ethereum/types';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import { AztecNode, EpochProvingJobTerminalState, ProverNodeApi } from '@aztec/stdlib/interfaces/server';

import { CheckpointSource } from './checkpoint_source.js';
import * as config from './config.js';
import { PartialProofPolicy } from './types.js';

/** Poll/timeout/delay durations (ms). Defaults come from `config`; overridable to keep tests fast. */
export interface PartialEpochPublisherTimings {
  syncPollIntervalMs: number;
  syncTimeoutMs: number;
  settleDelayMs: number;
  completionPollIntervalMs: number;
  completionTimeoutMs: number;
}

export interface PartialEpochPublisherCreateOptions {
  node: AztecNode;
  l1Client: ViemClient;
  partialProofPolicy: PartialProofPolicy;
  proverNode: ProverNodeApi;
  /** Block to begin syncing from. Defaults to the latest proven block. */
  fromBlock?: BlockNumber;
  pollingIntervalMS?: number;
  timings?: Partial<PartialEpochPublisherTimings>;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

export interface PartialEpochPublisherOptions extends Omit<PartialEpochPublisherCreateOptions, 'l1Client'> {
  epochDuration: number;
  fromBlock: BlockNumber;
}

export class PartialEpochPublisher {
  private readonly source: CheckpointSource;
  private readonly log: Logger;
  private readonly timings: PartialEpochPublisherTimings;

  // Latest checkpoint event awaiting evaluation. Overwritten by each new event so a long-running
  // proof never builds a backlog of stale prefixes — only the newest prefix is ever evaluated.
  private pending?: { epoch: EpochNumber; checkpoints: Checkpoint[] };
  // The single in-flight evaluation worker, if any.
  private worker?: Promise<void>;
  // Bumped on reorg / stop to cancel any in-flight wait and abandon the current evaluation.
  private generation = 0;
  // Checkpoint the tip-extension re-price has decided through. Its checkpoints arrive again as fresh
  // block-stream events, so prefixes at or below it are skipped. Reset on reorg.
  private evaluated?: { epoch: EpochNumber; checkpoint: CheckpointNumber };
  private stopped = false;

  constructor(private readonly options: PartialEpochPublisherOptions) {
    this.log = options.log ?? createLogger('atlatl:partial-epoch-proof-publisher');

    this.timings = {
      syncPollIntervalMs: config.PROVER_NODE_SYNC__POLL_INTERVAL_MS,
      syncTimeoutMs: config.PROVER_NODE_SYNC__TIMEOUT_MS,
      settleDelayMs: config.PROVER_NODE_SYNC__SETTLE_DELAY_MS,
      completionPollIntervalMs: config.PROOF_COMPLETION__POLL_INTERVAL_MS,
      completionTimeoutMs: config.PROOF_COMPLETION__TIMEOUT_MS,
      ...options.timings,
    };

    this.source = new CheckpointSource({
      node: options.node,
      epochDuration: options.epochDuration,
      fromBlock: options.fromBlock,
      pollingIntervalMS: options.pollingIntervalMS ?? config.CHECKPOINT_SOURCE__POLLING_INTERVAL_MS,
      log: this.log,
    });
  }

  static async create(options: PartialEpochPublisherCreateOptions): Promise<PartialEpochPublisher> {
    const { l1ContractAddresses } = await options.node.getNodeInfo();
    const rollup = new RollupContract(options.l1Client, l1ContractAddresses.rollupAddress.toString());
    const [epochDuration, fromBlock] = await Promise.all([
      rollup.getEpochDuration(),
      options.fromBlock ? Promise.resolve(options.fromBlock) : options.node.getProvenBlockNumber(),
    ]);

    return new PartialEpochPublisher({ ...options, epochDuration, fromBlock });
  }

  start(): void {
    this.source.start({
      onEpochCheckpoints: (epoch, checkpoints) => this.onEpochCheckpoints(epoch, checkpoints),
      onChainPruned: blockNumber => this.onChainPruned(blockNumber),
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation += 1; // cancels any in-flight wait
    this.pending = undefined;
    await this.source.stop();
    await this.worker;
  }

  private onEpochCheckpoints(epoch: EpochNumber, checkpoints: Checkpoint[]): void {
    // Record the latest prefix (overwrites any not-yet-evaluated one).
    this.pending = { epoch, checkpoints };

    // Start the worker if not already running.
    if (!this.worker) {
      this.worker = this.runWorker().finally(() => {
        this.worker = undefined;
      });
    }
  }

  private async runWorker(): Promise<void> {
    while (this.pending && !this.stopped) {
      // Process the latest available prefix.
      const { epoch, checkpoints } = this.pending;
      this.pending = undefined;
      await this.evaluateAndSubmit(epoch, checkpoints, this.generation);
    }
  }

  private async evaluateAndSubmit(epoch: EpochNumber, checkpoints: Checkpoint[], generation: number): Promise<void> {
    if (checkpoints.length === 0) {
      return;
    }

    const lastCheckpoint = checkpoints[checkpoints.length - 1].number;
    if (this.evaluated?.epoch === epoch && lastCheckpoint <= this.evaluated.checkpoint) {
      this.log.debug(`Epoch ${epoch} prefix through checkpoint ${lastCheckpoint} already evaluated, skipping`);
      return;
    }

    let shouldSubmit = false;
    try {
      const decision = await this.options.partialProofPolicy.shouldSubmit({ epoch, checkpoints });
      this.log.debug(
        `Epoch ${epoch} prefix of ${checkpoints.length} checkpoint(s): ` +
          `${decision.submit ? 'submit' : 'wait'}${decision.reason ? ` (${decision.reason})` : ''}`,
      );
      shouldSubmit = decision.submit;
    } catch (error) {
      this.log.error(`Error evaluating partial proof for epoch ${epoch}: ${error}`);
      await this.options.onError?.(error);
    }

    if (!shouldSubmit || !this.isCurrent(generation)) {
      return;
    }

    try {
      // The prover node proves the prefix it has synced, so wait for its checkpointed tip to reach the
      // evaluated prefix's last checkpoint before proving.
      const synced = await this.waitUntil(
        async () => (await this.options.proverNode.getL2Tips()).checkpointed.checkpoint.number >= lastCheckpoint,
        generation,
        this.timings.syncPollIntervalMs,
        this.timings.syncTimeoutMs,
        `prover node synced to checkpoint ${lastCheckpoint}`,
      );
      if (!synced) {
        return;
      }

      // `getL2Tips` reads the archiver, which advances before the CheckpointStore is updated, which is read by
      // `startProof`. Settle past that lag so `startProof` reads the synced tip.
      await sleep(this.timings.settleDelayMs);
      if (!this.isCurrent(generation)) {
        return;
      }

      // If the tip advances past the evaluated prefix during the wait, re-price the prefix that will actually
      // be proved.
      // There is still a small window between this read and the call to `startProof` in which the tip may
      // advance. Since we can't control the remote prover node's proving range, the best we can do is to
      // minimize this window.
      const tip = (await this.options.proverNode.getL2Tips()).checkpointed.checkpoint.number;
      let prefix = checkpoints;
      if (tip > lastCheckpoint) {
        prefix = await this.source.getEpochPrefix(epoch, tip);
        const decision = await this.options.partialProofPolicy.shouldSubmit({ epoch, checkpoints: prefix });
        this.log.debug(
          `Epoch ${epoch} synced prefix of ${prefix.length} checkpoint(s): ` +
            `${decision.submit ? 'submit' : 'wait'}${decision.reason ? ` (${decision.reason})` : ''}`,
        );
        if (!this.isCurrent(generation)) {
          return;
        }
        this.evaluated = { epoch, checkpoint: tip };
        if (!decision.submit) {
          return;
        }
      }
      if (!this.isCurrent(generation)) {
        return;
      }

      // Snapshot existing jobs for this epoch (terminal ones from earlier partial proofs).
      const priorJobs = await this.proverJobUuids(epoch);
      await this.options.proverNode.startProof(epoch);
      this.log.info(`Started partial proof for epoch ${epoch} (${prefix.length} checkpoint(s))`);

      // Wait for the started job(s) to reach a terminal state.
      await this.waitUntil(
        async () => {
          const jobs = (await this.options.proverNode.getJobs()).filter(
            job => job.epochNumber === epoch && !priorJobs.has(job.uuid),
          );
          return jobs.length > 0 && jobs.every(job => EpochProvingJobTerminalState.includes(job.status));
        },
        generation,
        this.timings.completionPollIntervalMs,
        this.timings.completionTimeoutMs,
        `partial proof for epoch ${epoch} to finish`,
      );
      this.log.info(`Partial proof for epoch ${epoch} finished`);
    } catch (error) {
      this.log.error(`Error starting partial proof for epoch ${epoch}: ${error}`);
      await this.options.onError?.(error);
    }
  }

  /** Whether this evaluation is still the current one (not superseded by a reorg, not stopped). */
  private isCurrent(generation: number): boolean {
    return !this.stopped && this.generation === generation;
  }

  /** Poll `check` every `intervalMs` until it is true. Stops if the evaluation is not current or timed out. */
  private async waitUntil(
    check: () => Promise<boolean>,
    generation: number,
    intervalMs: number,
    timeoutMs: number,
    name: string,
  ): Promise<boolean> {
    const { ready } = await retryUntil(
      async () => {
        if (!this.isCurrent(generation)) {
          return { ready: false };
        }
        return (await check()) ? { ready: true } : undefined;
      },
      name,
      timeoutMs / 1000,
      intervalMs / 1000,
    );
    return ready;
  }

  /** UUIDs of the prover node's current jobs for `epoch`. */
  private async proverJobUuids(epoch: EpochNumber): Promise<Set<string>> {
    const jobs = await this.options.proverNode.getJobs();
    return new Set(jobs.filter(job => job.epochNumber === epoch).map(job => job.uuid));
  }

  /** Handle a reorg immediately - not behind the worker's (possibly long) proof wait. */
  private async onChainPruned(blockNumber: BlockNumber): Promise<void> {
    this.log.debug(`Chain pruned to block ${blockNumber}`);
    // Cancels the in-flight evaluation.
    this.generation += 1;
    // Drops the now-stale pending prefix and evaluation watermark.
    this.pending = undefined;
    this.evaluated = undefined;
    try {
      await this.options.partialProofPolicy.handleReorg?.();
    } catch (error) {
      this.log.error(`Error handling reorg: ${error}`);
      await this.options.onError?.(error);
    }
  }
}
