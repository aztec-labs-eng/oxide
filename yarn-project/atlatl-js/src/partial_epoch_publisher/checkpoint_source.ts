import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import {
  L2BlockStream,
  type L2BlockStreamEvent,
  type L2BlockStreamEventHandler,
  L2TipsMemoryStore,
} from '@aztec/stdlib/block';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import { getEpochAtSlot } from '@aztec/stdlib/epoch-helpers';
import { AztecNode } from '@aztec/stdlib/interfaces/server';

export interface CheckpointSourceOptions {
  node: AztecNode;
  epochDuration: number;
  fromBlock: BlockNumber;
  pollingIntervalMS: number;
  log?: Logger;
}

export interface CheckpointHandlers {
  /** Called when a checkpoint is added, with the epoch's canonical prefix: every checkpoint from
   *  the epoch's first up to (and including) the one just checkpointed. */
  onEpochCheckpoints(epoch: EpochNumber, checkpoints: Checkpoint[]): void | Promise<void>;
  onChainPruned(blockNumber: BlockNumber): void | Promise<void>;
}

export class CheckpointSource implements L2BlockStreamEventHandler {
  private readonly blockStream: L2BlockStream;
  private readonly eventQueue = new SerialQueue();
  private readonly tipsStore: L2TipsMemoryStore;
  private handlers?: CheckpointHandlers;
  private readonly log: Logger;

  constructor(private readonly options: CheckpointSourceOptions) {
    this.log = options.log ?? createLogger('atlatl:checkpoint-source');
    this.tipsStore = new L2TipsMemoryStore();
    this.blockStream = new L2BlockStream(options.node, this.tipsStore, this, this.log, {
      pollIntervalMS: options.pollingIntervalMS,
      startingBlock: options.fromBlock,
      skipFinalized: true,
    });
  }

  start(handlers: CheckpointHandlers): void {
    this.handlers = handlers;
    this.eventQueue.start();
    this.blockStream.start();
  }

  async stop(): Promise<void> {
    await this.blockStream.stop();
    await this.eventQueue.end();
    this.handlers = undefined;
  }

  handleBlockStreamEvent(event: L2BlockStreamEvent): Promise<void> {
    return this.eventQueue.put(() => this.handle(event));
  }

  private async handle(event: L2BlockStreamEvent): Promise<void> {
    await this.tipsStore.handleBlockStreamEvent(event);

    switch (event.type) {
      case 'chain-checkpointed': {
        const checkpoint = event.checkpoint.checkpoint;
        const epoch = getEpochAtSlot(checkpoint.header.slotNumber, { epochDuration: this.options.epochDuration });
        const checkpoints = await this.getEpochPrefix(epoch, checkpoint.number);
        await this.handlers!.onEpochCheckpoints(epoch, checkpoints);
        break;
      }
      case 'chain-pruned':
        await this.handlers!.onChainPruned(event.block.number);
        break;
    }
  }

  /** The epoch's canonical checkpoint prefix from its first checkpoint up to (and including) `latest`. Caps at
   *  the epoch's own checkpoints, so a `latest` beyond the epoch boundary is safe. */
  async getEpochPrefix(epoch: EpochNumber, latest: CheckpointNumber): Promise<Checkpoint[]> {
    const inRange = (await this.options.node.getCheckpointsDataForEpoch(epoch)).filter(
      data => data.checkpointNumber <= latest,
    );
    if (inRange.length === 0) {
      return [];
    }
    const published = await this.options.node.getCheckpoints(inRange[0].checkpointNumber, inRange.length);
    return published.map(p => p.checkpoint);
  }
}
