import { EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { TxHash } from '@aztec/stdlib/tx';

import { TestERC20Abi } from '@oxide/l1-contracts';
import { L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { addressKey } from '@oxide/watcher-lib/address-key';
import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { type TransferEvent, TransferIngester } from '@oxide/watcher-lib/ingester';

import type { Hex, PublicClient } from 'viem';

import type { RelayerTelemetry } from '../relayer_telemetry.js';
import { type L1LogCursor, LogCursorSources, type StateStore, type WaitingBalanceOperation } from '../state/types.js';

/** How stale a waiting Balance operation's last `balanceOf` must be before it is re-read. */
export const DEFAULT_FULL_REVALIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Cap on waiting operations balance-checked per poll, so a large waiting set cannot burst the L1 RPC. */
export const DEFAULT_MAX_BALANCE_CHECKS_PER_POLL = 50;

export interface BalanceWatcherDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Tokens whose `Transfer` logs are ingested. A Balance operation naming anything else is never woken. */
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

/**
 * Wakes waiting `Balance` operations. Reuses the deposit mode's push model: one `TransferIngester` over the watched
 * token list under its own cursor, matching every window's recipients against the waiting rows with one indexed
 * lookup. The periodic `balanceOf` revalidation behind it covers non-standard tokens that emit no usable `Transfer`
 * and windows a failed poll never handed over.
 *
 * The funder screen is not here. A listed funder's transfer shows up in the `eth_simulateV1` quote of the sweep, so
 * the L1 operation screener catches it at quote time; waking on a transfer commits to nothing.
 */
export class BalanceWatcher {
  private readonly log: Logger;

  constructor(private readonly deps: BalanceWatcherDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-balance-watcher');
  }

  /** Whether a Balance operation naming `token` can ever be woken by this relayer. */
  watches(token: EthAddress): boolean {
    const key = addressKey(token);
    return this.deps.tokens.some(watched => addressKey(watched) === key);
  }

  /** Reads `token.balanceOf(account)`; the discovery check the syncer runs before it inserts a Balance operation. */
  readBalance(token: EthAddress, account: EthAddress): Promise<bigint> {
    return this.deps.publicClient.readContract({
      address: token.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [account.toString()],
    }) as Promise<bigint>;
  }

  /** Returns how many waiting operations this poll woke. */
  async runOnce(): Promise<number> {
    const wokenByBalance = await this.checkDueBalances();

    let wokenByTransfer = 0;
    const ingester = new TransferIngester({
      publicClient: this.deps.publicClient,
      cursorStore: this.cursorStore(),
      tokens: this.deps.tokens,
      window: this.deps.logWindow,
      maxReorgDepth: this.deps.maxReorgDepth,
      log: this.log,
      onEvents: async events => {
        wokenByTransfer += await this.recordMatches(events);
      },
      onReorg: block => this.returnOrphanedOperations(block),
    });
    const { number: chainTip, hash: chainTipHash } = await this.deps.publicClient.getBlock({ blockTag: 'latest' });
    await ingester.ingestUpTo(chainTip, chainTipHash);

    return wokenByBalance + wokenByTransfer;
  }

  /** Matches a window's transfer recipients against the waiting Balance rows, one indexed lookup per token. */
  private async recordMatches(events: TransferEvent[]): Promise<number> {
    let woken = 0;
    for (const [token, forToken] of groupByToken(events)) {
      // A zero-value transfer funds nothing, so it wakes nothing; anyone can forge one to any address.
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
        woken += await this.wake(operation, {
          triggerId: `transfer:${event.txHash}:${event.logIndex}`,
          source: 'transfer',
          block: event.block,
          txHash: event.txHash,
          logIndex: event.logIndex,
        });
      }
    }
    return woken;
  }

  /** Re-reads `balanceOf` for waiting operations whose last check is older than the revalidation interval. */
  private async checkDueBalances(): Promise<number> {
    const cutoff = new Date(
      Date.now() - (this.deps.fullRevalidationIntervalMs ?? DEFAULT_FULL_REVALIDATION_INTERVAL_MS),
    );
    const limit = this.deps.maxBalanceChecksPerPoll ?? DEFAULT_MAX_BALANCE_CHECKS_PER_POLL;
    let woken = 0;
    for (const operation of await this.deps.store.listBalanceOperationsDueForCheck(cutoff, limit)) {
      const balance = await this.readBalance(operation.token, operation.account);
      // Mark checked either way: a still-empty account is due again only after the next interval.
      await this.deps.store.markL1OperationBalanceChecked(operation.operationId);
      if (balance === 0n) {
        continue;
      }
      woken += await this.wake(operation, {
        triggerId: `balance:${operation.operationId}`,
        source: 'balance',
        balance,
      });
    }
    return woken;
  }

  /**
   * A rewound reorg range takes its transfer triggers with it. An operation woken only by a trigger in that range
   * goes back to `waiting` with a fresh budget; the rescan of the same range wakes it again if the transfer holds.
   */
  private async returnOrphanedOperations(fromBlock: bigint): Promise<void> {
    const orphaned = await this.deps.store.deleteL1OperationBalanceTriggersFromBlock(fromBlock);
    for (const operationId of orphaned) {
      const remaining = await this.deps.store.listL1OperationBalanceTriggers(operationId);
      if (remaining.length > 0) {
        continue;
      }
      if (await this.deps.store.returnL1OperationToWaiting(operationId)) {
        this.log.warn('L1 reorg took away the transfer that woke an L1 operation; waiting again', {
          event: 'l1_operation_returned_to_waiting',
          cause: 'reorg',
          operationId,
          fromBlock: Number(fromBlock),
        });
      }
    }
  }

  private async wake(
    operation: WaitingBalanceOperation,
    trigger: {
      triggerId: string;
      source: 'balance' | 'transfer';
      block?: bigint;
      txHash?: Hex;
      logIndex?: number;
      balance?: bigint;
    },
  ): Promise<number> {
    // The trigger row is written first so a reorg that rewinds past it can always find the operation it woke.
    await this.deps.store.recordL1OperationBalanceTrigger({ ...trigger, operationId: operation.operationId });
    if (!(await this.deps.store.wakeL1Operation(operation.operationId))) {
      return 0;
    }
    this.log.info('L1 operation condition fired; queueing for execution', {
      event: 'l1_operation_ready',
      condition: 'balance',
      source: trigger.source,
      operationId: operation.operationId,
      token: operation.token.toString().toLowerCase(),
      account: operation.account.toString().toLowerCase(),
      ...(trigger.block === undefined ? {} : { l1Block: Number(trigger.block) }),
    });
    return 1;
  }

  private cursorStore(): CursorStore {
    const key = this.cursorKey();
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

  private cursorKey(): Pick<L1LogCursor, 'source' | 'networkName' | 'address'> {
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

/**
 * Wakes waiting `BroadcastBlockProven` operations: those whose broadcast tx sits at or below the node's proven tip.
 *
 * The stored block number is only where the broadcast was last seen. Before waking, the tx receipt is re-read: a
 * receipt in a different block re-anchors the operation and it keeps waiting, and a broadcast with no receipt once
 * the proven tip has passed its block was pruned and never re-included, so its operation is dropped.
 */
export class ProvenWatcher {
  private readonly log: Logger;

  constructor(private readonly deps: ProvenWatcherDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-proven-watcher');
  }

  /** Returns how many waiting operations this poll woke. */
  async runOnce(provenBlock: number): Promise<number> {
    const waiting = await this.deps.store.listWaitingL1Operations(L1OperationConditionKind.BroadcastBlockProven);
    let woken = 0;
    // One receipt read per broadcast tx, however many operations it carried.
    const receipts = new Map<string, { block: bigint; hash?: string } | undefined>();
    for (const operation of waiting) {
      if (operation.l2BlockNumber > BigInt(provenBlock)) {
        continue;
      }
      if (!receipts.has(operation.l2TxHash)) {
        receipts.set(operation.l2TxHash, await this.readReceipt(operation.l2TxHash));
      }
      const receipt = receipts.get(operation.l2TxHash);
      if (!receipt) {
        await this.dropPruned(operation.operationId, operation.l2TxHash, operation.l2BlockNumber);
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
      if (!(await this.deps.store.wakeL1Operation(operation.operationId))) {
        continue;
      }
      woken++;
      this.log.info('L1 operation condition fired; queueing for execution', {
        event: 'l1_operation_ready',
        condition: 'broadcastBlockProven',
        operationId: operation.operationId,
        l2BlockNumber: operation.l2BlockNumber.toString(),
        provenBlock,
      });
    }
    return woken;
  }

  private async readReceipt(l2TxHash: string): Promise<{ block: bigint; hash?: string } | undefined> {
    const receipt = await this.deps.node.getTxReceipt(TxHash.fromString(l2TxHash));
    if (!receipt || receipt.blockNumber === undefined) {
      return undefined;
    }
    return { block: BigInt(receipt.blockNumber), hash: receipt.blockHash?.toString() };
  }

  private async dropPruned(operationId: `0x${string}`, l2TxHash: string, l2BlockNumber: bigint): Promise<void> {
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
