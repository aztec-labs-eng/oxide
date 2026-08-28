import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import { createLogger } from '@aztec/foundation/log';

import type { GetContractEventsReturnType, Hex, PublicClient } from 'viem';
import { parseAbi } from 'viem';

import { type CursorStore, ReorgSafeCursor } from './reorg_cursor.js';

const ERC20_TRANSFER_ABI = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);

/** Yields ascending `[fromBlock, toBlock]` windows of at most `window` blocks for RPC `eth_getLogs` limits. */
function* l1BlockWindows(range: {
  fromBlock: bigint;
  toBlock: bigint;
  window: bigint;
}): Generator<{ fromBlock: bigint; toBlock: bigint }> {
  const { fromBlock, toBlock, window } = range;
  for (let lo = fromBlock; lo <= toBlock; lo += window) {
    yield { fromBlock: lo, toBlock: lo + window - 1n > toBlock ? toBlock : lo + window - 1n };
  }
}

export interface TransferEvent {
  token: EthAddress;
  sender: EthAddress;
  recipient: EthAddress;
  value: bigint;
  block: bigint;
  txHash: Hex;
  logIndex: number;
}

export interface TransferIngesterOptions {
  publicClient: PublicClient;
  cursorStore: CursorStore;
  /** ERC20s whose Transfer events are ingested, unfiltered by recipient. */
  tokens: EthAddress[];
  /** Max blocks per `eth_getLogs` call. */
  window: bigint;
  maxReorgDepth?: bigint;
  /** Fail on a missing cursor instead of starting near the tip; for cursors seeded explicitly before the first poll. */
  requireCursor?: boolean;
  log?: Logger;
  /** Called once per non-empty scanned window with every token's events in it, sorted by (block, logIndex). */
  onEvents: (events: TransferEvent[]) => Promise<void>;
  /** Called with the rewind target block when a reorg is detected, before rescanning resumes. */
  onReorg?: (from: bigint) => Promise<void>;
}

/**
 * Scans every Transfer event for `tokens`, unfiltered by recipient, and hands each window's events to `onEvents`
 */
export class TransferIngester {
  private readonly cursor: ReorgSafeCursor;

  constructor(private readonly options: TransferIngesterOptions) {
    this.cursor = new ReorgSafeCursor({
      store: options.cursorStore,
      publicClient: options.publicClient,
      maxReorgDepth: options.maxReorgDepth,
      requireCursor: options.requireCursor,
      log: options.log ?? createLogger('watcher-lib:transfer-ingester'),
    });
  }

  /**
   * Ingests Transfers up to `chainTip` and advances the cursor once the full range has been scanned. A failure
   * leaves the cursor untouched, so the next call rescans the whole range from the previous tip.
   */
  async ingestUpTo(chainTip: bigint, chainTipHash: Hex): Promise<void> {
    const { from, rewound } = await this.cursor.getScanFrom(chainTip);
    if (rewound) {
      await this.options.onReorg?.(from);
    }

    if (from <= chainTip) {
      for (const { fromBlock, toBlock } of l1BlockWindows({
        fromBlock: from,
        toBlock: chainTip,
        window: this.options.window,
      })) {
        const events: TransferEvent[] = [];
        for (const token of this.options.tokens) {
          const logs = await this.options.publicClient.getContractEvents({
            address: token.toString(),
            abi: ERC20_TRANSFER_ABI,
            eventName: 'Transfer',
            fromBlock,
            toBlock,
          });
          events.push(...this.#toTransferEvents(token, logs));
        }
        if (events.length > 0) {
          events.sort((a, b) => (a.block !== b.block ? Number(a.block - b.block) : a.logIndex - b.logIndex));
          await this.options.onEvents(events);
        }
      }
    }

    await this.cursor.advance(chainTip, chainTipHash);
  }

  #toTransferEvents(
    token: EthAddress,
    logs: GetContractEventsReturnType<typeof ERC20_TRANSFER_ABI, 'Transfer'>,
  ): TransferEvent[] {
    return logs
      .filter(
        l => l.transactionHash !== null && l.blockNumber !== null && l.logIndex !== null && l.args.from && l.args.to,
      )
      .map(l => ({
        token,
        sender: EthAddress.fromString(l.args.from!),
        recipient: EthAddress.fromString(l.args.to!),
        value: l.args.value ?? 0n,
        block: l.blockNumber!,
        txHash: l.transactionHash!,
        logIndex: l.logIndex!,
      }));
  }
}
