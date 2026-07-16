import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec/aztec.js/events';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import type { EventMetadataDefinition, FunctionSelector } from '@aztec/stdlib/abi';
import type { TxHash } from '@aztec/stdlib/tx';

import { type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import {
  computeL1OperationId,
  extractL1Operations,
  l1OperationEventMetadata,
  l1OperationEventSelector,
} from './l1_operation_broadcast.js';

export interface L1OperationSyncerDeps {
  node: AztecNode;
  store: StateStore;
  sipaBroadcaster: AztecAddress;
  /** L2 network name keying the broadcaster cursor. */
  networkName: string;
  logger?: Logger;
}

/**
 * Reads `L1Operation` public logs into the `pending_l1_operations` table. The log is only a signal: the payload
 * lives in the broadcast tx's public call arguments, which the node holds until the tx finalizes, so the syncer
 * scans through the *pending* L2 head. The cursor only commits to the proven tip; the unproven window is re-scanned
 * every poll, which is idempotent because operations are content-keyed and terminal rows are never resurrected.
 */
export class L1OperationSyncer {
  private readonly log: Logger;
  private selector?: FunctionSelector;
  private eventMetadata?: EventMetadataDefinition;

  constructor(private readonly deps: L1OperationSyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-syncer');
  }

  async runOnce(): Promise<number> {
    const head = await this.deps.node.getBlockNumber();
    const provenBlock = await this.deps.node.getBlockNumber('proven');
    const cursor = await this.deps.store.getL2Cursor(this.cursorKey());
    // A fresh store bootstraps at the proven tip: older payloads are pruned, so a historical scan could
    // only log unrecoverable-payload warnings.
    const lastProcessed = cursor ? Number(cursor.blockNumber) : Math.min(provenBlock, head);
    const fromBlock = Math.max(lastProcessed + 1, 1);

    if (head < fromBlock) {
      await this.advanceCursor(BigInt(lastProcessed));
      return 0;
    }

    let discovered = 0;
    const processedTxs = new Set<string>();
    let afterEvent: EventCursor | undefined;
    do {
      const { events, nextCursor } = await getPublicEvents(this.deps.node, await this.metadata(), {
        contractAddress: this.deps.sipaBroadcaster,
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
        discovered += await this.processTx(txHash, BigInt(event.metadata.l2BlockNumber));
      }
      afterEvent = nextCursor;
    } while (afterEvent);

    // Clamp to head: `provenBlock` is fetched after `head` and can overtake it (chain progressed between the two
    // calls, or a load balancer routed them to differently-synced nodes). Logs were only fetched through `head`, so
    // committing past it would permanently skip the blocks in between.
    await this.advanceCursor(BigInt(Math.min(provenBlock, head)));
    return discovered;
  }

  /** Fetch the broadcast tx and persist every operation it carries. */
  private async processTx(txHash: TxHash, l2BlockNumber: bigint): Promise<number> {
    const l2TxHash = txHash.toString();
    if (await this.deps.store.hasL1OperationsForL2Tx(this.deps.sipaBroadcaster, l2TxHash)) {
      return 0;
    }

    const tx = await this.deps.node.getTxByHash(txHash);
    if (!tx) {
      this.log.warn('Broadcast tx no longer held by the node; L1 operation payload is unrecoverable', {
        event: 'l1_operation_tx_unavailable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    const operations = extractL1Operations(tx, await this.eventSelector());
    if (operations.length === 0) {
      this.log.warn('L1Operation log without decodable public call arguments', {
        event: 'l1_operation_undecodable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    for (const operation of operations) {
      const operationId = computeL1OperationId(operation);
      await this.deps.store.upsertPendingL1Operation({
        operationId,
        sipaBroadcaster: this.deps.sipaBroadcaster,
        l2TxHash,
        l2BlockNumber,
        target: operation.target,
        payoutToken: operation.payoutToken,
        calldata: operation.calldata,
        status: 'pending',
        attempts: 0,
      });
      this.log.info('Discovered L1 operation from L2 broadcast', {
        event: 'l1_operation_discovered',
        operationId,
        target: operation.target.toString().toLowerCase(),
        payoutToken: operation.payoutToken.toString().toLowerCase(),
        calldataBytes: operation.calldata.length,
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
    }
    return operations.length;
  }

  private async eventSelector(): Promise<FunctionSelector> {
    this.selector ??= await l1OperationEventSelector();
    return this.selector;
  }

  private async metadata(): Promise<EventMetadataDefinition> {
    this.eventMetadata ??= await l1OperationEventMetadata();
    return this.eventMetadata;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.l1OperationBroadcaster,
      networkName: this.deps.networkName,
      address: this.deps.sipaBroadcaster,
    };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
  }
}
