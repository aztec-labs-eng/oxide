import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';
import {
  L2BlockStream,
  type L2BlockStreamEvent,
  type L2BlockStreamEventHandler,
  L2TipsMemoryStore,
} from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import type { TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import { PermanentError } from '@oxide/oxide-client/errors.js';
import {
  type LocatedWithdrawalMessage,
  type WithdrawalInTx,
  verifyWithdrawalInTx,
} from '@oxide/oxide-client/withdrawal_in_tx.js';
import {
  L1OperationConditionKind,
  extractL1Operations,
  l1OperationEventSelector,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import {
  decodeFinalizationRequest,
  hasFinalizationRequestMagic,
} from '@oxide/oxide-lib/withdrawal_finalization_request.js';

import { blockStreamSourceFromAztecNode, getInitialBlockHash } from './node_block_stream_source.js';

/** A finalization request matched against its initiation tx. */
export type VerifiedFinalizationRequest = WithdrawalInTx & LocatedWithdrawalMessage;

/** Upper bound on the transactions whose requests stay in memory. */
const MAX_CACHED_TXS = 10_000;

/** Wait between the polls for new L2 blocks of a {@link FinalizationRequestWatcher}. */
const WATCHER_POLL_INTERVAL_MS = 1_000;

/**
 * Reads the finalization requests that an initiation tx broadcast to relayers and keeps them. The requests travel in
 * the tx's public call arguments, which the node holds only for a limited time, so a service reads them when it first
 * sees the tx and keeps them until it finalizes or claims the withdrawal. Each request is verified against the
 * initiation tx's operation DA and L2-to-L1 messages; others are dropped.
 *
 * A withdrawal without a request (the owner finalizes it directly) is not discoverable here: the owner's encrypted
 * recovery data is not public. The owner can restore and share its request again.
 */
export class FinalizationRequestSource {
  private readonly cache = new Map<string, VerifiedFinalizationRequest[]>();
  private selector?: FunctionSelector;
  private readonly log: Logger;

  constructor(
    private readonly node: Pick<AztecNode, 'getTxByHash' | 'getTxEffect'>,
    private readonly portal: PortalDomain,
    /** The Broadcaster whose calls carry the requests. Calls to other contracts are ignored. */
    private readonly broadcaster: AztecAddress,
    logger?: Logger,
  ) {
    this.log = logger ?? createLogger('oxide-relayer:finalization-requests');
  }

  /** The verified requests of `txHash`, in withdrawal index order. `effect` saves a node read when the caller has it. */
  async requestsFor(txHash: TxHash, effect?: TxEffect): Promise<VerifiedFinalizationRequest[]> {
    const key = txHash.toString();
    const cached = this.cache.get(key);
    if (cached) {
      return cached;
    }
    const tx = await this.node.getTxByHash(txHash);
    if (!tx) {
      // Not cached: a node that has not yet received the tx can still serve it later.
      return [];
    }
    const operations = extractL1Operations(tx, await this.eventSelector(), this.broadcaster);
    const verified: VerifiedFinalizationRequest[] = [];
    const seen = new Set<number>();
    for (const operation of operations) {
      if (
        operation.condition.kind !== L1OperationConditionKind.MessageInOutbox ||
        !operation.target.equals(this.portal.l1Portal) ||
        !hasFinalizationRequestMagic(operation.calldata)
      ) {
        continue;
      }
      let withdrawal: WithdrawalInTx;
      try {
        withdrawal = { txHash, finalizationData: decodeFinalizationRequest(operation.calldata) };
      } catch (error) {
        this.warnDropped(key, error);
        continue;
      }
      try {
        const message = await verifyWithdrawalInTx(this.node, this.portal, withdrawal, effect);
        // The first valid request of a withdrawal wins.
        if (seen.has(message.withdrawalIndex)) {
          continue;
        }
        seen.add(message.withdrawalIndex);
        verified.push({ ...withdrawal, ...message });
      } catch (error) {
        // A missing tx effect is transient; a mismatch is not.
        if (!(error instanceof PermanentError)) {
          throw error;
        }
        this.warnDropped(key, error);
      }
    }
    verified.sort((a, b) => a.withdrawalIndex - b.withdrawalIndex);
    if (verified.length > 0) {
      this.remember(key, verified);
    }
    return verified;
  }

  async request(txHash: TxHash, withdrawalIndex: number): Promise<VerifiedFinalizationRequest | undefined> {
    return (await this.requestsFor(txHash)).find(request => request.withdrawalIndex === withdrawalIndex);
  }

  private warnDropped(txHash: string, error: unknown): void {
    this.log.warn('Dropping a finalization request that does not decode or match its initiation tx', {
      txHash,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private remember(key: string, requests: VerifiedFinalizationRequest[]): void {
    if (this.cache.size >= MAX_CACHED_TXS) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(key, requests);
  }

  private async eventSelector(): Promise<FunctionSelector> {
    this.selector ??= await l1OperationEventSelector();
    return this.selector;
  }
}

/**
 * Reads the finalization requests of each new L2 block into a {@link FinalizationRequestSource}, while the node still
 * serves the block's txs. The node drops a tx when its block is finalized. The claim collector discovers a withdrawal
 * only when the proof of its block lands, and an early proof can finalize the block before that.
 */
export class FinalizationRequestWatcher implements L2BlockStreamEventHandler {
  private blockStream?: L2BlockStream;
  private tipsStore?: L2TipsMemoryStore;
  private readonly log: Logger;

  constructor(
    private readonly node: AztecNode,
    private readonly requestSource: FinalizationRequestSource,
    logger?: Logger,
  ) {
    this.log = logger ?? createLogger('oxide-relayer:finalization-request-watcher');
  }

  async start(): Promise<void> {
    this.tipsStore = new L2TipsMemoryStore(await getInitialBlockHash(this.node));
    // Finalized blocks are skipped: the node no longer serves their txs.
    this.blockStream = new L2BlockStream(blockStreamSourceFromAztecNode(this.node), this.tipsStore, this, this.log, {
      pollIntervalMS: WATCHER_POLL_INTERVAL_MS,
      skipFinalized: true,
    });
    this.blockStream.start();
  }

  async stop(): Promise<void> {
    await this.blockStream?.stop();
  }

  async handleBlockStreamEvent(event: L2BlockStreamEvent): Promise<void> {
    await this.tipsStore!.handleBlockStreamEvent(event);
    if (event.type !== 'blocks-added') {
      return;
    }
    for (const block of event.blocks) {
      for (const effect of block.body.txEffects) {
        // A withdrawal sends an L2-to-L1 message, so a tx without one has no request to read.
        if (effect.l2ToL1Msgs.length === 0) {
          continue;
        }
        try {
          await this.requestSource.requestsFor(effect.txHash, effect);
        } catch (error) {
          this.log.warn('Could not read the finalization requests of a tx', {
            txHash: effect.txHash.toString(),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
}
