import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec-labs/aztec.js/events';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';

import { classifyL1Operation } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import {
  type BroadcastL1Operation,
  L1OperationConditionKind,
  computeL1OperationId,
  extractL1Operations,
  l1OperationEventSelector,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { addressKey } from '@oxide/watcher-lib/address-key';

import type { RelayerSkipReason, RelayerTelemetry } from '../relayer_telemetry.js';
import {
  type L1OperationStatus,
  type L2LogCursor,
  LogCursorSources,
  type PendingL1Operation,
  type StateStore,
} from '../state/types.js';
import type { BalanceWatcher, OutboxWatcher } from './l1_operation_condition.js';
import type { L1OperationOwnership } from './l1_operation_router.js';
import type { PayoutTokenFilter } from './payout_token_registry.js';
import { type BroadcastInclusion, SharedBroadcastReads } from './shared_broadcast_reads.js';
import type { WithdrawalCompletion } from './withdrawal_completion.js';

/** Per-poll counts: operations first seen on L2, and waiting operations whose condition fired. */
export interface L1OperationSyncSummary {
  discovered: number;
  markedPending: number;
}

export interface L1OperationSyncerDeps {
  node: AztecNode;
  store: StateStore;
  broadcaster: AztecAddress;
  ownership: L1OperationOwnership;
  /** Finds the withdrawal finalizations that are not withdrawals of this worker's Portal. */
  withdrawalCompletion: Pick<WithdrawalCompletion, 'isForAnotherPortal'>;
  payoutTokens: PayoutTokenFilter;
  /** The reads of the broadcast txs. The workers of a process share them. The default is for one syncer only. */
  broadcastReads?: SharedBroadcastReads;
  /** The tokens of the `Balance` operations that the syncer keeps. It reads them on each check, so they can change. */
  watchedTokens: () => readonly EthAddress[];
  /** Marks waiting `Balance` operations pending. Undefined leaves them waiting forever. */
  balanceWatcher?: BalanceWatcher;
  /** Marks waiting `MessageInOutbox` operations pending. */
  outboxWatcher?: OutboxWatcher;
  telemetry?: RelayerTelemetry;
  logger?: Logger;
}

/**
 * Reads `L1Operation` public logs into the `pending_l1_operations` table. The log is only a signal: the payload
 * lives in the broadcast tx's public call arguments, which the node holds until the tx finalizes, so the syncer
 * scans through the *pending* L2 head. The cursor only commits to the proven tip; the unproven window is re-scanned
 * every poll.
 */
export class L1OperationSyncer {
  private readonly log: Logger;
  private selector?: FunctionSelector;
  /** Skipped operation IDs by L2 block, so a skip in the re-scanned unproven window counts once. */
  private readonly skipped = new Map<string, bigint>();
  private readonly broadcastReads: SharedBroadcastReads;

  constructor(private readonly deps: L1OperationSyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-syncer');
    this.broadcastReads = deps.broadcastReads ?? new SharedBroadcastReads(deps.node);
  }

  async runOnce(): Promise<L1OperationSyncSummary> {
    const head = await this.deps.node.getBlockNumber();
    const provenBlock = await this.deps.node.getBlockNumber('proven');
    const cursor = await this.deps.store.getL2Cursor(this.cursorKey());
    // A fresh store bootstraps at the proven tip: older payloads are pruned, so a historical scan could
    // only log unrecoverable-payload warnings.
    const lastProcessed = cursor ? Number(cursor.blockNumber) : Math.min(provenBlock, head);
    const fromBlock = Math.max(lastProcessed + 1, 1);

    if (head < fromBlock) {
      await this.advanceCursor(BigInt(lastProcessed));
      return { discovered: 0, markedPending: await this.runWatchers() };
    }

    let discovered = 0;
    const processedTxs = new Set<string>();
    let afterEvent: EventCursor | undefined;
    do {
      const { events, nextCursor } = await getPublicEvents(this.deps.node, BroadcasterContract.events.L1Operation, {
        contractAddress: this.deps.broadcaster,
        fromBlock: BlockNumber(fromBlock),
        toBlock: BlockNumber(head + 1),
        afterEvent,
      });
      for (const event of events) {
        const txHash = event.metadata.txHash;
        if (!txHash || processedTxs.has(txHash.toString())) {
          continue;
        }
        processedTxs.add(txHash.toString());
        discovered += await this.processTx({
          txHash,
          l2BlockNumber: BigInt(event.metadata.l2BlockNumber),
          l2BlockHash: event.metadata.l2BlockHash,
        });
      }
      afterEvent = nextCursor;
    } while (afterEvent);

    // Clamp to head: `provenBlock` is fetched after `head` and can overtake it (chain progressed between the two
    // calls, or a load balancer routed them to differently-synced nodes). Logs were only fetched through `head`, so
    // committing past it would permanently skip the blocks in between.
    await this.advanceCursor(BigInt(Math.min(provenBlock, head)));
    return { discovered, markedPending: await this.runWatchers() };
  }

  private async runWatchers(): Promise<number> {
    const byOutbox = (await this.deps.outboxWatcher?.runOnce()) ?? 0;
    const byBalance = (await this.deps.balanceWatcher?.runOnce()) ?? 0;
    return byOutbox + byBalance;
  }

  /** Fetch the broadcast tx and persist every operation that this broadcaster enqueued in it. */
  private async processTx(inclusion: BroadcastInclusion): Promise<number> {
    const { txHash, l2BlockNumber } = inclusion;
    const l2TxHash = txHash.toString();
    const known = await this.deps.store.l2BlockForL2Tx(this.deps.broadcaster, l2TxHash);
    if (known !== undefined) {
      // A pruned and re-included broadcast comes back under the same tx hash in a new block. Its operations are
      // already stored; only where they are anchored changed.
      if (known !== l2BlockNumber) {
        await this.deps.store.setL1OperationL2Block(this.deps.broadcaster, l2TxHash, l2BlockNumber);
        this.log.info('Broadcast tx re-included in another L2 block; re-anchoring its operations', {
          event: 'l1_operation_reanchored',
          l2TxHash,
          from: known.toString(),
          to: l2BlockNumber.toString(),
        });
      }
      return 0;
    }

    const tx = await this.broadcastReads.getTx(inclusion);
    if (!tx) {
      this.log.warn('Broadcast tx no longer held by the node; L1 operation payload is unrecoverable', {
        event: 'l1_operation_tx_unavailable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    const operations = extractL1Operations(tx, await this.eventSelector(), this.deps.broadcaster);
    if (operations.length === 0) {
      this.log.warn('L1Operation log without decodable public call arguments', {
        event: 'l1_operation_undecodable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    // Two equal operations in one tx have one ID, so key them by ID to drop duplicates.
    const byId = new Map(operations.map(operation => [computeL1OperationId(operation, txHash), operation] as const));
    const pending: PendingL1Operation[] = [];
    for (const [operationId, operation] of byId) {
      if (!(await this.handles(operation, inclusion))) {
        this.log.debug('Leaving L1 operation to another worker on this broadcaster', {
          operationId,
          target: operation.target.toString().toLowerCase(),
          payoutToken: operation.payoutToken.toString().toLowerCase(),
          l2TxHash,
        });
        continue;
      }
      if (!this.deps.payoutTokens.accepts(operation.payoutToken)) {
        if (this.recordSkip(operation, operationId, l2BlockNumber, 'payout_token')) {
          this.log.info('Skipping L1 operation that pays out in a token this relayer does not accept', {
            event: 'l1_operation_skipped',
            operationId,
            payoutToken: operation.payoutToken.toString().toLowerCase(),
            l2TxHash,
          });
        }
        continue;
      }
      if (
        operation.condition.kind === L1OperationConditionKind.Balance &&
        !this.watchesToken(operation.condition.token)
      ) {
        if (this.recordSkip(operation, operationId, l2BlockNumber, 'unwatched_balance_token')) {
          this.log.info('Skipping L1 operation that waits on a token this relayer does not watch', {
            event: 'l1_operation_skipped',
            operationId,
            token: operation.condition.token.toString().toLowerCase(),
            l2TxHash,
          });
        }
        continue;
      }
      const status: L1OperationStatus =
        operation.condition.kind === L1OperationConditionKind.Immediate ? 'pending' : 'waiting';
      pending.push({
        operationId,
        broadcaster: this.deps.broadcaster,
        l2TxHash,
        l2BlockNumber,
        target: operation.target,
        payoutToken: operation.payoutToken,
        calldata: operation.calldata,
        condition: operation.condition,
        status,
        attempts: 0,
        createdAt: new Date(),
      });
    }
    await this.deps.store.upsertPendingL1Operation(...pending);
    for (const operation of pending) {
      const { operationId, status } = operation;
      this.log.info('Discovered L1 operation from L2 broadcast', {
        event: 'l1_operation_discovered',
        operationId,
        status,
        condition: L1OperationConditionKind[operation.condition.kind],
        target: operation.target.toString().toLowerCase(),
        payoutToken: operation.payoutToken.toString().toLowerCase(),
        calldataBytes: operation.calldata.length,
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      if (status === 'waiting') {
        this.deps.telemetry?.l1OperationOutcome('waiting', classifyL1Operation(operation));
      }
    }
    return pending.length;
  }

  /**
   * Whether this worker handles an operation of the broadcast tx. The router decides, and a worker also leaves each
   * withdrawal finalization that is not a withdrawal of its Portal: the withdrawal message names the Portal, and the
   * target does not. The check reads the tx effect of the block that the log of the broadcast names.
   */
  private async handles(operation: BroadcastL1Operation, inclusion: BroadcastInclusion): Promise<boolean> {
    if (!this.deps.ownership.owns(operation)) {
      return false;
    }
    if (operation.condition.kind !== L1OperationConditionKind.MessageInOutbox) {
      return true;
    }
    const request = { l2TxHash: inclusion.txHash.toString(), calldata: operation.calldata };
    const chain = { getTxEffect: () => this.broadcastReads.getTxEffect(inclusion) };
    return !(await this.deps.withdrawalCompletion.isForAnotherPortal(request, chain));
  }

  /** Returns true on the first skip. Keeps the latest block, so a re-included tx stays until the cursor passes it. */
  private recordSkip(
    operation: BroadcastL1Operation,
    operationId: string,
    l2BlockNumber: bigint,
    reason: RelayerSkipReason,
  ): boolean {
    const first = !this.skipped.has(operationId);
    this.skipped.set(operationId, l2BlockNumber);
    if (first) {
      this.deps.telemetry?.l1OperationSkippedFor(reason, classifyL1Operation(operation));
    }
    return first;
  }

  private watchesToken(token: EthAddress): boolean {
    const key = addressKey(token);
    return this.deps.watchedTokens().some(watched => addressKey(watched) === key);
  }

  private async eventSelector(): Promise<FunctionSelector> {
    this.selector ??= await l1OperationEventSelector();
    return this.selector;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'address'> {
    return {
      source: LogCursorSources.l1OperationBroadcaster,
      address: this.deps.broadcaster,
    };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
    this.broadcastReads.forgetThrough(blockNumber);
    for (const [operationId, l2BlockNumber] of this.skipped) {
      if (l2BlockNumber <= blockNumber) {
        this.skipped.delete(operationId);
      }
    }
  }
}
