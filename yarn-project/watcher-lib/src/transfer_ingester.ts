import type { Logger } from '@aztec/foundation/log';
import { createLogger } from '@aztec/foundation/log';

import type { Address, Hex, PublicClient } from 'viem';
import { parseAbi } from 'viem';

import { scanLogsInWindows } from './log_scan.js';
import { type CursorStore, ReorgSafeCursor } from './reorg_cursor.js';
import type { TransferEvent, TransferEventStore } from './transfer_event_store.js';

const ERC20_TRANSFER_ABI = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);

interface TransferLog {
  transactionHash: Hex | null;
  blockNumber: bigint | null;
  logIndex: number | null;
  args: { to?: Address; value?: bigint };
}

export interface TransferIngesterOptions {
  publicClient: PublicClient;
  store: TransferEventStore;
  cursorStore: CursorStore;
  /** ERC20s whose Transfer events are ingested, unfiltered by recipient. */
  tokens: Address[];
  /** Max blocks per `eth_getLogs` call. */
  window: bigint;
  maxReorgDepth?: bigint;
  log?: Logger;
}

/**
 * Ingests every Transfer event for `tokens` into a `TransferEventStore`, unfiltered by recipient — matching happens
 * locally against the ingested table instead of pushing a per-recipient filter down to the RPC provider.
 */
export class TransferIngester {
  private readonly cursor: ReorgSafeCursor;

  constructor(private readonly options: TransferIngesterOptions) {
    this.cursor = new ReorgSafeCursor({
      store: options.cursorStore,
      publicClient: options.publicClient,
      maxReorgDepth: options.maxReorgDepth,
      log: options.log ?? createLogger('watcher-lib:transfer-ingester'),
    });
  }

  /** Ingests Transfers up to `chainTip` and advances the cursor to it. */
  async ingestUpTo(chainTip: bigint, chainTipHash: Hex): Promise<void> {
    const { from, rewound } = await this.cursor.getScanFrom(chainTip);
    if (rewound) {
      await this.options.store.deleteFromBlock(from);
    }

    if (from <= chainTip) {
      for (const token of this.options.tokens) {
        await scanLogsInWindows<TransferLog>(
          this.options.publicClient,
          {
            address: token,
            abi: ERC20_TRANSFER_ABI,
            eventName: 'Transfer',
            fromBlock: from,
            toBlock: chainTip,
            window: this.options.window,
          },
          async logs => {
            const events = this.#toTransferEvents(token, logs);
            if (events.length > 0) {
              await this.options.store.insert(events);
            }
          },
        );
      }
    }

    await this.cursor.advance(chainTip, chainTipHash);
  }

  #toTransferEvents(token: Address, logs: TransferLog[]): TransferEvent[] {
    return logs
      .filter(l => l.transactionHash !== null && l.blockNumber !== null && l.logIndex !== null && l.args.to)
      .map(l => ({
        token,
        recipient: l.args.to!,
        value: l.args.value ?? 0n,
        block: l.blockNumber!,
        txHash: l.transactionHash!,
        logIndex: l.logIndex!,
      }));
  }
}
