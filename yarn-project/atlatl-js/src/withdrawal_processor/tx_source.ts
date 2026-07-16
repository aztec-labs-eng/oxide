import { BlockNumber } from '@aztec/foundation/branded-types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import {
  type CheckpointId,
  L2Block,
  type L2BlockId,
  L2BlockStream,
  type L2BlockStreamEvent,
  type L2BlockStreamEventHandler,
  L2TipsMemoryStore,
} from '@aztec/stdlib/block';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import { getEpochAtSlot } from '@aztec/stdlib/epoch-helpers';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';

import {
  blockStreamSourceFromAztecNode,
  getFullCheckpoints,
  getInitialBlockHash,
} from '../node_block_stream_source.js';
import type { Binding, DiscoveryCursor, ObservedTx } from './types.js';

export interface TxSourceOptions {
  binding: Binding;
  node: AztecNode;
  /** Block to begin syncing from. Defaults to genesis when the tips store has no prior progress. */
  fromBlock?: BlockNumber;
  // When false (the default), finalized blocks from `fromBlock` onward are still emitted, so a resume after
  // downtime re-scans any blocks that finalized while the processor was down. Only set true if some external
  // record already guarantees finalized blocks were handled.
  skipFinalized?: boolean;
  pollingIntervalMS: number;
  log?: Logger;
}

export interface BlockRange {
  fromBlock: BlockNumber;
  toBlock: BlockNumber;
}

export interface TxHandlers {
  onBlocksAdded(range: BlockRange): void | Promise<void>;
  // All txs of one checkpoint.
  onObservedTxs(cursor: DiscoveryCursor, txs: ObservedTx[]): void | Promise<void>;
  onBlocksProven(range: BlockRange): void | Promise<void>;
  // A re-org: `cursor` is the canonical checkpointed tip: jobs beyond its checkpoint are orphaned.
  onChainPruned(cursor: DiscoveryCursor): void | Promise<void>;
}

export class TxSource implements L2BlockStreamEventHandler {
  private blockStream?: L2BlockStream;
  private readonly eventQueue = new SerialQueue();
  private tipsStore?: L2TipsMemoryStore;
  private handlers?: TxHandlers;
  private lastProcessedProvenBlock: BlockNumber;
  private readonly log: Logger;

  constructor(private readonly options: TxSourceOptions) {
    this.log = options.log ?? createLogger('atlatl:tx-source');
    this.lastProcessedProvenBlock = BlockNumber(Math.max(0, (options.fromBlock ?? 0) - 1));
  }

  async start(handlers: TxHandlers): Promise<void> {
    this.handlers = handlers;
    this.tipsStore = new L2TipsMemoryStore(await getInitialBlockHash(this.options.node));
    this.blockStream = new L2BlockStream(
      blockStreamSourceFromAztecNode(this.options.node),
      this.tipsStore,
      this,
      this.log,
      {
        pollIntervalMS: this.options.pollingIntervalMS,
        startingBlock: this.options.fromBlock,
        skipFinalized: true,
      },
    );
    this.eventQueue.start();
    this.blockStream.start();
  }

  async stop(): Promise<void> {
    await this.blockStream?.stop();
    await this.eventQueue.end();
    this.handlers = undefined;
  }

  handleBlockStreamEvent(event: L2BlockStreamEvent): Promise<void> {
    return this.eventQueue.put(() => this.handle(event));
  }

  private async handle(event: L2BlockStreamEvent): Promise<void> {
    await this.tipsStore!.handleBlockStreamEvent(event);

    switch (event.type) {
      case 'blocks-added':
        await this.processNewBlocks(event.blocks);
        break;
      case 'chain-checkpointed': {
        // The event carries only the ids; fetch the full payload on demand. `event.block` is the checkpoint's
        // last block.
        const [checkpoint] = await getFullCheckpoints(this.options.node, event.checkpoint.number, 1);
        if (!checkpoint || checkpoint.number !== event.checkpoint.number) {
          this.log.warn(`Checkpoint ${event.checkpoint.number} not found on node (reorg?); skipping event`);
          break;
        }
        await this.processCheckpoint(checkpoint, event.block);
        break;
      }
      case 'chain-proven':
        await this.processProvenBlocks(event.block.number);
        break;
      case 'chain-pruned':
        // `event.checkpointed` is the canonical checkpointed tip that survives the prune.
        await this.processChainPruned(event.checkpointed.checkpoint, event.checkpointed.block);
        break;
    }
  }

  private async processNewBlocks(blocks: L2Block[]) {
    const fromBlock = BlockNumber(blocks[0].number);
    const toBlock = BlockNumber(blocks[blocks.length - 1].number);
    await this.handlers!.onBlocksAdded({ fromBlock, toBlock });
  }

  private async processCheckpoint(checkpoint: Checkpoint, lastBlock: L2BlockId): Promise<void> {
    if (checkpoint.blocks.length === 0) {
      return;
    }
    const epochNumber = getEpochAtSlot(checkpoint.header.slotNumber, {
      epochDuration: this.options.binding.epochDuration,
    });
    const checkpointNumber = checkpoint.number;
    // Hand the whole checkpoint over at once so discovery persists its jobs and records the cursor atomically.
    const txs: ObservedTx[] = [];
    for (const block of checkpoint.blocks) {
      block.body.txEffects.forEach((txEffect, txIndexInBlock) => {
        txs.push({ epochNumber, checkpointNumber, blockNumber: block.number, txIndexInBlock, txEffect });
      });
    }
    const cursor: DiscoveryCursor = {
      checkpointNumber,
      blockNumber: lastBlock.number,
      blockHash: lastBlock.hash,
    };
    await this.handlers!.onObservedTxs(cursor, txs);
  }

  private async processProvenBlocks(provenTip: BlockNumber): Promise<void> {
    if (provenTip <= this.lastProcessedProvenBlock) {
      return;
    }
    await this.handlers!.onBlocksProven({
      fromBlock: BlockNumber(this.lastProcessedProvenBlock + 1),
      toBlock: provenTip,
    });
    this.lastProcessedProvenBlock = provenTip;
  }

  private async processChainPruned(checkpoint: CheckpointId, lastBlock: L2BlockId): Promise<void> {
    const cursor: DiscoveryCursor = {
      checkpointNumber: checkpoint.number,
      blockNumber: lastBlock.number,
      blockHash: lastBlock.hash,
    };
    await this.handlers!.onChainPruned(cursor);
    this.lastProcessedProvenBlock = BlockNumber(Math.min(lastBlock.number, this.lastProcessedProvenBlock));
  }
}
