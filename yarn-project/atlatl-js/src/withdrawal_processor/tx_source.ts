import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import {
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
import type { BlockStreamTicker } from './block_stream_clock.js';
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
  /** Drives every pass of the block stream; one clock is shared by every stream of a process. */
  clock: BlockStreamTicker;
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
  // A re-org: `agreedBlock` is the last block that survived; jobs and discovery coverage beyond it are orphaned.
  onChainPruned(agreedBlock: L2BlockId, provenBlock: L2BlockId): void | Promise<void>;
}

export class TxSource implements L2BlockStreamEventHandler {
  private blockStream?: L2BlockStream;
  private unsubscribe?: () => Promise<void>;
  private readonly eventQueue = new SerialQueue();
  private tipsStore?: L2TipsMemoryStore;
  private handlers?: TxHandlers;
  private lastProcessedProvenBlock: BlockNumber;
  private lastProcessedCheckpoint = CheckpointNumber(0);
  private lastProcessedBlock = BlockNumber(0);
  private readonly log: Logger;

  constructor(private readonly options: TxSourceOptions) {
    this.log = options.log ?? createLogger('atlatl:tx-source');
    this.lastProcessedProvenBlock = BlockNumber(Math.max(0, (options.fromBlock ?? 0) - 1));
  }

  async start(handlers: TxHandlers): Promise<void> {
    this.handlers = handlers;
    const fromBlock = this.options.fromBlock ?? BlockNumber(1);
    this.lastProcessedBlock = BlockNumber(Math.max(0, fromBlock - 1));
    // Anchor the checkpoint discovery cursor at the checkpoint before `fromBlock`, so the first
    // `chain-checkpointed` event backfills from there rather than observing only the tip checkpoint.
    // Re-observing the boundary checkpoint is harmless: discovery dedupes whole checkpoints by cursor.
    if (fromBlock > 1) {
      const previousBlock = await this.options.node.getBlock(BlockNumber(fromBlock - 1));
      this.lastProcessedCheckpoint = CheckpointNumber(Math.max(0, (previousBlock?.checkpointNumber ?? 1) - 1));
    }
    this.tipsStore = new L2TipsMemoryStore(await getInitialBlockHash(this.options.node));
    this.blockStream = new L2BlockStream(
      blockStreamSourceFromAztecNode(this.options.node),
      this.tipsStore,
      this,
      this.log,
      {
        startingBlock: this.options.fromBlock,
        skipFinalized: this.options.skipFinalized ?? false,
      },
    );
    this.eventQueue.start();
    const stream = this.blockStream;
    this.unsubscribe = this.options.clock.subscribe(() => stream.sync());
  }

  async stop(): Promise<void> {
    await this.unsubscribe?.();
    this.unsubscribe = undefined;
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
      case 'chain-checkpointed':
        // The event is a thin notification carrying only the tip's ids, and the tip may have advanced
        // several checkpoints since the last pass. Every unobserved checkpoint up to it must be
        // discovered, or the txs of non-tip checkpoints are silently lost.
        await this.processCheckpointsUpTo(event.checkpoint.number);
        break;
      case 'chain-proven':
        await this.processProvenBlocks(event.block.number);
        break;
      case 'chain-pruned':
        // `event.block` is the last block in a checkpoint (reorgs replace whole checkpoints) that local and
        //  source agree on; everything above it may have been replaced.
        // `event.proven` is the source's final tip — a reorg can never reach below it.
        await this.processChainPruned(event.block, event.proven);
        break;
    }
  }

  private async processNewBlocks(blocks: L2Block[]) {
    const fromBlock = BlockNumber(blocks[0].number);
    const toBlock = BlockNumber(blocks[blocks.length - 1].number);
    await this.handlers!.onBlocksAdded({ fromBlock, toBlock });
  }

  /** Fetches and discovers every checkpoint after the cursor up to `tip`, in order, advancing the cursor per checkpoint. */
  private async processCheckpointsUpTo(tip: CheckpointNumber): Promise<void> {
    while (this.lastProcessedCheckpoint < tip) {
      const from = CheckpointNumber(this.lastProcessedCheckpoint + 1);
      const limit = Math.min(tip - this.lastProcessedCheckpoint, 10);
      const checkpoints = await getFullCheckpoints(this.options.node, from, limit);
      if (checkpoints.length === 0 || checkpoints[0].number !== from) {
        // The node no longer serves a checkpoint the event promised (reorg mid-fetch). Leave the cursor
        // where it is; the stream reconciles with a prune and a fresh tip event.
        this.log.warn(`Checkpoints from ${from} not found on node (reorg?); skipping event`, { tip });
        return;
      }
      for (const checkpoint of checkpoints) {
        const lastBlock = checkpoint.blocks.at(-1);
        if (checkpoint.number !== this.lastProcessedCheckpoint + 1) {
          // A gap in the fetched range means the node's view is mid-update; retry on the next event.
          this.log.warn(`Checkpoint range from ${from} has a gap at ${checkpoint.number}; retrying on the next event`);
          return;
        }
        if (!lastBlock) {
          // A published checkpoint always has blocks, so an empty payload means the node's view is mid-update.
          // Keep the cursor so the next event retries instead of skipping the checkpoint's txs forever.
          this.log.warn(`Checkpoint ${checkpoint.number} fetched without blocks; retrying on the next event`);
          return;
        }
        await this.processCheckpoint(checkpoint, {
          number: lastBlock.number,
          hash: (await lastBlock.hash()).toString(),
        });
        this.lastProcessedCheckpoint = checkpoint.number;
        this.lastProcessedBlock = lastBlock.number;
      }
    }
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

  private async processChainPruned(
    agreedBlock: L2BlockId,
    proven: { block: L2BlockId; checkpoint: { number: CheckpointNumber } },
  ): Promise<void> {
    const provenCheckpoint = proven.checkpoint.number;
    await this.handlers!.onChainPruned(agreedBlock, proven.block);
    this.lastProcessedProvenBlock = BlockNumber(Math.min(proven.block.number, this.lastProcessedProvenBlock));
    // If the prune replaced blocks we already observed, the checkpoint numbers above the fork can no longer be
    // trusted: Rewind the discovery walk to the fork's checkpoint.
    if (agreedBlock.number < this.lastProcessedBlock) {
      let rewindToCheckpoint: number = provenCheckpoint;
      try {
        // `onChainPruned` has already pruned the store, so a throw here would leave a pruned store with a stale
        // cursor and silently skip the replacements: swallow the error (network or missing block) and fall back
        // to the proven checkpoint.
        rewindToCheckpoint =
          (await this.options.node.getBlock(agreedBlock.number))?.checkpointNumber ?? provenCheckpoint;
      } catch (err) {
        this.log.warn(
          `Failed to resolve fork block ${agreedBlock.number} after prune; rewinding to proven checkpoint ${provenCheckpoint}`,
          err,
        );
      }
      this.lastProcessedCheckpoint = CheckpointNumber(rewindToCheckpoint);
      this.lastProcessedBlock = agreedBlock.number;
    }
  }
}
