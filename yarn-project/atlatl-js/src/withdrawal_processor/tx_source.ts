import { BlockNumber } from '@aztec/foundation/branded-types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import {
  L2Block,
  L2BlockStream,
  type L2BlockStreamEvent,
  type L2BlockStreamEventHandler,
  L2TipsMemoryStore,
} from '@aztec/stdlib/block';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import { getEpochAtSlot } from '@aztec/stdlib/epoch-helpers';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';

import type { Binding, ObservedTx } from './types.js';

export interface TxSourceOptions {
  binding: Binding;
  node: AztecNode;
  /** Block to begin syncing from. Defaults to genesis when the tips store has no prior progress. */
  fromBlock?: BlockNumber;
  pollingIntervalMS: number;
  log?: Logger;
}

export interface BlockRange {
  fromBlock: BlockNumber;
  toBlock: BlockNumber;
}

export interface TxHandlers {
  onBlocksAdded(range: BlockRange): void | Promise<void>;
  onObservedTxs(blockNumber: BlockNumber, txs: ObservedTx[]): void | Promise<void>;
  onBlocksProven(range: BlockRange): void | Promise<void>;
  onChainPruned(blockNumber: BlockNumber): void | Promise<void>;
}

export class TxSource implements L2BlockStreamEventHandler {
  private readonly blockStream: L2BlockStream;
  private readonly eventQueue = new SerialQueue();
  private readonly tipsStore: L2TipsMemoryStore;
  private handlers?: TxHandlers;
  private lastProcessedProvenBlock: BlockNumber;

  constructor(private readonly options: TxSourceOptions) {
    const log = options.log ?? createLogger('atlatl:tx-source');
    this.tipsStore = new L2TipsMemoryStore();
    this.lastProcessedProvenBlock = BlockNumber(Math.max(0, (options.fromBlock ?? 0) - 1));
    this.blockStream = new L2BlockStream(options.node, this.tipsStore, this, log, {
      pollIntervalMS: options.pollingIntervalMS,
      startingBlock: options.fromBlock,
      skipFinalized: true,
    });
  }

  start(handlers: TxHandlers): Promise<void> {
    this.handlers = handlers;
    this.eventQueue.start();
    this.blockStream.start();
    return Promise.resolve();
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
      case 'blocks-added':
        await this.processNewBlocks(event.blocks);
        break;
      case 'chain-checkpointed':
        await this.processCheckpoint(event.checkpoint.checkpoint);
        break;
      case 'chain-proven':
        await this.processProvenBlocks(event.block.number);
        break;
      case 'chain-pruned':
        await this.processChainPruned(event.block.number);
        break;
    }
  }

  private async processNewBlocks(blocks: L2Block[]) {
    const fromBlock = BlockNumber(blocks[0].number);
    const toBlock = BlockNumber(blocks[blocks.length - 1].number);
    await this.handlers!.onBlocksAdded({ fromBlock, toBlock });
  }

  private async processCheckpoint(checkpoint: Checkpoint): Promise<void> {
    const epochNumber = getEpochAtSlot(checkpoint.header.slotNumber, {
      epochDuration: this.options.binding.epochDuration,
    });
    const checkpointNumber = checkpoint.number;
    for (const block of checkpoint.blocks) {
      const txs = block.body.txEffects.map((txEffect, txIndexInBlock) => ({
        epochNumber,
        checkpointNumber,
        blockNumber: block.number,
        txIndexInBlock,
        txEffect,
      }));
      await this.handlers!.onObservedTxs(block.number, txs);
    }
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

  private async processChainPruned(blockNumber: BlockNumber): Promise<void> {
    // `blockNumber` is the last correct block (new tip of the proposed chain).
    await this.handlers!.onChainPruned(blockNumber);
    this.lastProcessedProvenBlock = BlockNumber(Math.min(blockNumber, this.lastProcessedProvenBlock));
  }
}
