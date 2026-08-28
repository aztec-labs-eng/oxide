import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec/aztec.js/events';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { type Logger, createLogger } from '@aztec/foundation/log';
import type { FunctionSelector } from '@aztec/stdlib/abi';
import type { TxHash } from '@aztec/stdlib/tx';

import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

import { type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';
import { extractWithdrawalPayloads, withdrawalPayloadEventSelector } from './withdrawal_payload_broadcast.js';

export interface WithdrawalPayloadSyncerDeps {
  node: AztecNode;
  store: StateStore;
  sipaBroadcaster: AztecAddress;
  networkName: string;
  logger?: Logger;
}

/**
 * Recovers future withdrawal payload bytes from SIPABroadcaster public-call arguments.
 *
 * The node retains these arguments only until finalization. The syncer therefore scans the pending window on every
 * poll. SQLite keys candidates by `(contentHash, payloadHash)`, so repeated broadcasts collapse without preventing a
 * later valid candidate from being stored.
 */
export class WithdrawalPayloadSyncer {
  private readonly log: Logger;
  private selector?: FunctionSelector;

  constructor(private readonly deps: WithdrawalPayloadSyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:withdrawal-payload-syncer');
  }

  async runOnce(): Promise<number> {
    const head = await this.deps.node.getBlockNumber();
    const provenBlock = await this.deps.node.getBlockNumber('proven');
    const cursor = await this.deps.store.getL2Cursor(this.cursorKey());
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
      const { events, nextCursor } = await getPublicEvents(
        this.deps.node,
        SIPABroadcasterContract.events.WithdrawalPayload,
        {
          contractAddress: this.deps.sipaBroadcaster,
          fromBlock: BlockNumber(fromBlock),
          toBlock: BlockNumber(head + 1),
          afterEvent,
        },
      );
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

    await this.advanceCursor(BigInt(Math.min(provenBlock, head)));
    return discovered;
  }

  private async processTx(txHash: TxHash, l2BlockNumber: bigint): Promise<number> {
    const l2TxHash = txHash.toString();
    const tx = await this.deps.node.getTxByHash(txHash);
    if (!tx) {
      this.log.warn('Broadcast tx no longer held by the node; withdrawal payload is unrecoverable', {
        event: 'withdrawal_payload_tx_unavailable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    const payloads = extractWithdrawalPayloads(tx, await this.eventSelector());
    if (payloads.length === 0) {
      this.log.warn('WithdrawalPayload log without decodable public call arguments', {
        event: 'withdrawal_payload_undecodable',
        l2TxHash,
        l2BlockNumber: l2BlockNumber.toString(),
      });
      return 0;
    }

    let discovered = 0;
    for (const payload of payloads) {
      const existing = await this.deps.store.getWithdrawalPayload(payload.contentHash, payload.payloadHash);
      await this.deps.store.upsertWithdrawalPayload({
        ...payload,
        source: 'broadcast',
        sipaBroadcaster: this.deps.sipaBroadcaster,
        sourceTxHash: l2TxHash,
        sourceBlockNumber: l2BlockNumber,
      });
      if (!existing) {
        discovered++;
        this.log.info('Discovered withdrawal payload from L2 broadcast', {
          event: 'withdrawal_payload_discovered',
          contentHash: payload.contentHash.toString(),
          payloadHash: payload.payloadHash.toString(),
          payloadType: payload.payloadType,
          payloadBytes: payload.payload.length,
          l2TxHash,
          l2BlockNumber: l2BlockNumber.toString(),
        });
      }
    }
    return discovered;
  }

  private async eventSelector(): Promise<FunctionSelector> {
    this.selector ??= await withdrawalPayloadEventSelector();
    return this.selector;
  }

  private cursorKey(): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.withdrawalPayloadBroadcaster,
      networkName: this.deps.networkName,
      address: this.deps.sipaBroadcaster,
    };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL2Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
  }
}
