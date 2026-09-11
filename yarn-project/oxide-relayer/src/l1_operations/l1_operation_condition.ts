import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { TxHash } from '@aztec/stdlib/tx';

import { TestERC20Abi } from '@oxide/l1-contracts';
import { L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { addressKey } from '@oxide/watcher-lib/address-key';
import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { type TransferEvent, TransferIngester } from '@oxide/watcher-lib/ingester';

import type { PublicClient } from 'viem';

import type { RelayerTelemetry } from '../relayer_telemetry.js';
import { type L1LogCursor, LogCursorSources, type StateStore, type WaitingBalanceOperation } from '../state/types.js';

/** How stale a waiting Balance operation's last `balanceOf` must be before it is re-read. */
export const DEFAULT_FULL_REVALIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Cap on waiting operations balance-checked per poll, so a large waiting set cannot burst the L1 RPC. */
export const DEFAULT_MAX_BALANCE_CHECKS_PER_POLL = 50;

export interface BalanceWatcherDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Tokens whose `Transfer` logs are ingested. The syncer only stores Balance operations naming one of them. */
  tokens: EthAddress[];
  /** L1 network name keying the discovery cursor. */
  networkName: string;
  /** Max blocks per `eth_getLogs` call. */
  logWindow: bigint;
  maxReorgDepth?: bigint;
  fullRevalidationIntervalMs?: number;
  maxBalanceChecksPerPoll?: number;
  logger?: Logger;
}

/** Checks whether operations conditioned by incoming balance are ready and marks them as such if yes. */
export class BalanceWatcher {
  private readonly log: Logger;

  constructor(private readonly deps: BalanceWatcherDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-balance-watcher');
  }

  /** Returns how many waiting operations this poll woke. */
  async runOnce(): Promise<number> {
    const markedByBalance = await this.#checkDueBalances();

    let markedByTransfer = 0;
    const ingester = new TransferIngester({
      publicClient: this.deps.publicClient,
      cursorStore: this.#cursorStore(),
      tokens: this.deps.tokens,
      window: this.deps.logWindow,
      maxReorgDepth: this.deps.maxReorgDepth,
      log: this.log,
      onEvents: async events => {
        markedByTransfer += await this.#recordMatches(events);
      },
    });
    const { number: chainTip, hash: chainTipHash } = await this.deps.publicClient.getBlock({ blockTag: 'latest' });
    await ingester.ingestUpTo(chainTip, chainTipHash);

    return markedByBalance + markedByTransfer;
  }

  /** Matches a window's transfer recipients against the waiting Balance rows, one indexed lookup per token. */
  async #recordMatches(events: TransferEvent[]): Promise<number> {
    let markedPending = 0;
    for (const [token, forToken] of groupByToken(events)) {
      // A zero-value transfer funds nothing, so it marks nothing pending; anyone can forge one to any address.
      const funding = forToken.filter(event => event.value > 0n);
      const matched = await this.deps.store.findWaitingBalanceOperations(
        token,
        dedupeAddresses(funding.map(e => e.recipient)),
      );
      if (matched.length === 0) {
        continue;
      }
      const byAccount = new Map(matched.map(operation => [addressKey(operation.account), operation]));
      for (const event of funding) {
        const operation = byAccount.get(addressKey(event.recipient));
        if (!operation) {
          continue;
        }
        byAccount.delete(addressKey(event.recipient));
        markedPending += await this.#markPending(operation, 'transfer', event.block);
      }
    }
    return markedPending;
  }

  /**
   * Reads `balanceOf` for waiting operations that were never checked or whose last check is older than the
   * revalidation interval.
   */
  async #checkDueBalances(): Promise<number> {
    const cutoff = new Date(
      Date.now() - (this.deps.fullRevalidationIntervalMs ?? DEFAULT_FULL_REVALIDATION_INTERVAL_MS),
    );
    const limit = this.deps.maxBalanceChecksPerPoll ?? DEFAULT_MAX_BALANCE_CHECKS_PER_POLL;
    let markedPending = 0;
    for (const operation of await this.deps.store.listBalanceOperationsDueForCheck(cutoff, limit)) {
      const balance = await this.#readBalance(operation.token, operation.account);
      // Mark checked either way: a still-empty account is due again only after the next interval.
      await this.deps.store.markL1OperationBalanceChecked(operation.operationId);
      if (balance === 0n) {
        continue;
      }
      markedPending += await this.#markPending(operation, 'balance');
    }
    return markedPending;
  }

  async #markPending(
    operation: WaitingBalanceOperation,
    source: 'balance' | 'transfer',
    block?: bigint,
  ): Promise<number> {
    if (!(await this.deps.store.markL1OperationPending(operation.operationId))) {
      return 0;
    }
    this.log.info('L1 operation condition fired; queueing for execution', {
      event: 'l1_operation_ready',
      condition: 'balance',
      source,
      operationId: operation.operationId,
      token: operation.token.toString().toLowerCase(),
      account: operation.account.toString().toLowerCase(),
      ...(block === undefined ? {} : { l1Block: Number(block) }),
    });
    return 1;
  }

  #readBalance(token: EthAddress, account: EthAddress): Promise<bigint> {
    return this.deps.publicClient.readContract({
      address: token.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [account.toString()],
    }) as Promise<bigint>;
  }

  #cursorStore(): CursorStore {
    const key = this.#cursorKey();
    return {
      get: async () => {
        const cursor = await this.deps.store.getL1Cursor(key);
        return cursor?.blockHash ? { block: cursor.blockNumber, hash: cursor.blockHash } : undefined;
      },
      set: async ref => {
        await this.deps.store.upsertL1Cursor({
          ...key,
          blockNumber: ref.block,
          blockHash: ref.hash,
          lastPolledAt: new Date(),
        });
      },
    };
  }

  #cursorKey(): Pick<L1LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.l1OperationTransferDiscovery,
      networkName: this.deps.networkName,
      // One cursor spans every watched token, so it is keyed by the zero address rather than a token.
      address: EthAddress.ZERO,
    };
  }
}

export interface ProvenWatcherDeps {
  node: AztecNode;
  store: StateStore;
  telemetry?: RelayerTelemetry;
  logger?: Logger;
}

/** Checks whether operations conditioned by a proven l2 block are ready and marks them as such if yes. */
export class ProvenWatcher {
  private readonly log: Logger;

  constructor(private readonly deps: ProvenWatcherDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-proven-watcher');
  }

  /** Returns how many waiting operations this poll woke. */
  async runOnce(provenBlock: number): Promise<number> {
    const waiting = await this.deps.store.listWaitingL1Operations(L1OperationConditionKind.BroadcastBlockProven);
    let markedPending = 0;
    // One receipt read per broadcast tx, however many operations it carried.
    const receipts = new Map<string, { block: bigint; hash?: string } | undefined>();
    for (const operation of waiting) {
      if (operation.l2BlockNumber > BigInt(provenBlock)) {
        continue;
      }
      if (!receipts.has(operation.l2TxHash)) {
        receipts.set(operation.l2TxHash, await this.#readReceipt(operation.l2TxHash));
      }
      const receipt = receipts.get(operation.l2TxHash);
      if (!receipt) {
        await this.#dropPruned(operation.operationId, operation.l2TxHash, operation.l2BlockNumber);
        continue;
      }
      if (receipt.block !== operation.l2BlockNumber) {
        await this.deps.store.setL1OperationL2Block(
          operation.sipaBroadcaster,
          operation.l2TxHash,
          receipt.block,
          receipt.hash,
        );
        this.log.info('Broadcast tx was re-included in another L2 block; waiting for that one to prove', {
          event: 'l1_operation_reanchored',
          operationId: operation.operationId,
          l2TxHash: operation.l2TxHash,
          from: operation.l2BlockNumber.toString(),
          to: receipt.block.toString(),
        });
        continue;
      }
      if (!(await this.deps.store.markL1OperationPending(operation.operationId))) {
        continue;
      }
      markedPending++;
      this.log.info('L1 operation condition fired; queueing for execution', {
        event: 'l1_operation_ready',
        condition: 'broadcastBlockProven',
        operationId: operation.operationId,
        l2BlockNumber: operation.l2BlockNumber.toString(),
        provenBlock,
      });
    }
    return markedPending;
  }

  async #readReceipt(l2TxHash: string): Promise<{ block: bigint; hash?: string } | undefined> {
    const receipt = await this.deps.node.getTxReceipt(TxHash.fromString(l2TxHash));
    if (!receipt || receipt.blockNumber === undefined) {
      return undefined;
    }
    return { block: BigInt(receipt.blockNumber), hash: receipt.blockHash?.toString() };
  }

  async #dropPruned(operationId: `0x${string}`, l2TxHash: string, l2BlockNumber: bigint): Promise<void> {
    if (!(await this.deps.store.setL1OperationStatus(operationId, 'dropped'))) {
      return;
    }
    this.deps.telemetry?.l1OperationOutcome('dropped');
    this.log.warn('Broadcast tx was pruned and never re-included; dropping the L1 operation', {
      event: 'l1_operation_dropped',
      cause: 'broadcast_pruned',
      operationId,
      l2TxHash,
      l2BlockNumber: l2BlockNumber.toString(),
    });
  }
}

/** Groups a window's events by token so each token needs one indexed lookup. */
function groupByToken(events: TransferEvent[]): Array<[EthAddress, TransferEvent[]]> {
  const byKey = new Map<string, { token: EthAddress; events: TransferEvent[] }>();
  for (const event of events) {
    const key = addressKey(event.token);
    const entry = byKey.get(key) ?? { token: event.token, events: [] };
    entry.events.push(event);
    byKey.set(key, entry);
  }
  return [...byKey.values()].map(({ token, events: forToken }) => [token, forToken]);
}

/** Dedupes by lowercased address string, keeping the first-seen `EthAddress` instance for each. */
function dedupeAddresses(addresses: EthAddress[]): EthAddress[] {
  const byKey = new Map<string, EthAddress>();
  for (const address of addresses) {
    const key = addressKey(address);
    if (!byKey.has(key)) {
      byKey.set(key, address);
    }
  }
  return [...byKey.values()];
}
