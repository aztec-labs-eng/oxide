import { Fr } from '@aztec/aztec.js/fields';
import { RollupContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { FrozenEvent, OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { buildWithdrawalPortalCalldata } from '@oxide/oxide-client/atlatl/process_withdrawal_request.js';
import { PermanentError } from '@oxide/oxide-client/errors.js';
import { computeSiloedWithdrawalTag, extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
import { getUserPayloadHash, getWithdrawAndExecuteContentHash } from '@oxide/oxide-lib/content_hash.js';
import {
  assertPlainWithdrawalTip,
  encodePlainRelayerPayload,
  encodePlainWithdrawalPayload,
} from '@oxide/oxide-lib/plain_withdrawal.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BuildPortalCalldataResult,
  DecodedMessage,
  DiscoveredMessage,
  ObservedTx,
  PortalAdaptor,
  PortalContext,
  TxRef,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import type { WatchContractEventReturnType } from 'viem';

/** The freeze snapshot fields the adaptor needs to gate withdrawals against the boundary. */
type FreezeBoundary = Pick<FrozenEvent, 'checkpointNumber' | 'epochNumber'>;

export class WithdrawalAdaptor implements PortalAdaptor {
  private unwatch?: WatchContractEventReturnType;

  private constructor(
    private readonly node: AztecNode,
    private readonly portal: OxidePortalContract,
    private readonly rollup: RollupContract,
    private readonly signer: TeeSigner,
    private readonly operationExecutor: EthAddress,
    private readonly plainWithdrawalExecutor: EthAddress,
    /** Subsidy manager the executor claims from, or zero to claim nothing. */
    private readonly withdrawalSubsidyManager: EthAddress,
    /** Siloed tag identifying this portal's withdrawal logs. */
    private readonly siloedWithdrawalTag: Fr,
    /** Freeze boundary the adaptor gates against. Undefined until the portal freezes. */
    private freeze: FreezeBoundary | undefined,
  ) {}

  static async create(
    node: AztecNode,
    portal: OxidePortalContract,
    rollup: RollupContract,
    signer: TeeSigner,
    operationExecutor: EthAddress,
    plainWithdrawalExecutor: EthAddress,
    withdrawalSubsidyManager: EthAddress,
  ): Promise<WithdrawalAdaptor> {
    const siloedWithdrawalTag = await computeSiloedWithdrawalTag(await portal.getL2Portal());
    const adaptor = new WithdrawalAdaptor(
      node,
      portal,
      rollup,
      signer,
      operationExecutor,
      plainWithdrawalExecutor,
      withdrawalSubsidyManager,
      siloedWithdrawalTag,
      undefined,
    );
    // Subscribes to the one-shot `Frozen` event so withdrawals are gated against the freeze boundary.
    adaptor.unwatch = portal.listenToFrozen(event => {
      adaptor.freeze = event;
      adaptor.unwatch?.();
      adaptor.unwatch = undefined;
    });
    // The event only fires for freezes observed after subscribing, so a portal already frozen at startup is
    // caught here.
    if (await portal.isFrozen()) {
      const [checkpointNumber, epochNumber] = await Promise.all([
        portal.getFreezeCheckpointNumber(),
        portal.getFreezeEpochNumber(),
      ]);
      adaptor.freeze = { checkpointNumber, epochNumber };
      adaptor.unwatch?.();
      adaptor.unwatch = undefined;
    }
    return adaptor;
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
  }

  decodeMessages(tx: ObservedTx): DecodedMessage[] {
    if (this.isCutOffByFreeze(tx)) {
      return [];
    }
    const withdrawals = extractWithdrawalMessages(tx.txEffect, this.siloedWithdrawalTag);
    for (const withdrawal of withdrawals) {
      if (withdrawal.proverTip > withdrawal.amount) {
        throw new PermanentError('Withdrawal tips exceed the withdrawal amount.');
      }
    }
    return withdrawals.map((withdrawal, withdrawalIndex) => ({
      content: getWithdrawAndExecuteContentHash(
        withdrawal.executor,
        withdrawal.userPayloadHash,
        withdrawal.amount,
        withdrawal.proverTip,
        withdrawal.randomness,
      ),
      executor: withdrawal.executor,
      userPayloadHash: withdrawal.userPayloadHash,
      recipient: withdrawal.recipient,
      relayerTip: withdrawal.relayerTip,
      proverTip: withdrawal.proverTip,
      withdrawalIndex,
    }));
  }

  async buildPortalCalldata(
    tx: TxRef,
    message: DiscoveredMessage,
    portalContext: PortalContext,
  ): Promise<BuildPortalCalldataResult> {
    try {
      // Re-check the freeze boundary against the current snapshot rather than the one seen at discovery:
      // a freeze can land between a withdrawal's discovery and its finalization.
      if (this.isCutOffByFreeze(tx)) {
        return { status: 'error', reason: `Withdrawal in epoch ${tx.epochNumber} was cut off by the freeze` };
      }
      if (!message.executor.equals(this.plainWithdrawalExecutor)) {
        return { status: 'park', reason: `Unknown withdrawal executor ${message.executor}` };
      }
      if (message.recipient.equals(EthAddress.ZERO)) {
        return { status: 'park', reason: 'Withdrawal recipient is zero' };
      }
      const userPayload = encodePlainWithdrawalPayload({
        recipient: message.recipient,
        relayerTip: message.relayerTip,
      });
      if (!getUserPayloadHash(userPayload).equals(message.userPayloadHash)) {
        return { status: 'park', reason: 'Withdrawal user payload hash does not match published metadata' };
      }

      const archiveRoot = await this.rollup.archiveAt(tx.checkpointNumber);
      // The membership proof resolves this archive, whose checkpoint-end block must be on the node.
      const checkpointEndBlock = await this.node.getBlockData({ archive: archiveRoot });
      if (!checkpointEndBlock) {
        return { status: 'retry', reason: 'Archive reference is not yet available' };
      }

      const [portalFrozen, fpcFundingCut, indexedTxEffect] = await Promise.all([
        this.portal.isFrozen(),
        this.portal.getFpcFundingCut(),
        this.node.getTxEffect(tx.txHash),
      ]);
      if (!indexedTxEffect) {
        return { status: 'retry', reason: 'Withdrawal transaction effect is not yet available' };
      }
      const withdrawal = extractWithdrawalMessages(indexedTxEffect.data, this.siloedWithdrawalTag)[
        message.withdrawalIndex
      ];
      if (
        !withdrawal ||
        !withdrawal.executor.equals(message.executor) ||
        !withdrawal.userPayloadHash.equals(message.userPayloadHash)
      ) {
        return { status: 'park', reason: 'Withdrawal published metadata does not match the discovered message' };
      }
      if (withdrawal.recipient.equals(EthAddress.ZERO)) {
        return { status: 'park', reason: 'Withdrawal recipient is zero' };
      }
      try {
        assertPlainWithdrawalTip(
          withdrawal.amount,
          withdrawal.proverTip,
          withdrawal.relayerTip,
          fpcFundingCut,
          portalFrozen,
        );
      } catch (error: any) {
        return { status: 'park', reason: error.message };
      }

      const relayerPayload = encodePlainRelayerPayload({
        tipRecipient: this.operationExecutor,
        subsidyManager: this.withdrawalSubsidyManager,
      });
      const portalCalldata = await buildWithdrawalPortalCalldata(
        { portal: this.portal, chain: this.node, signer: this.signer, l2Token: portalContext.l2Portal },
        {
          txHash: tx.txHash,
          archiveRoot,
          withdrawalIndex: message.withdrawalIndex,
          messageIndexInTx: message.messageIndexInTx,
          userPayload,
          relayerPayload,
        },
      );
      return {
        status: 'success',
        portalCalldata,
      };
    } catch (error: any) {
      // Deterministic refusals (enclave application-level rejects, inconsistent witness inputs) are permanent;
      // everything else (e.g. a transient node/network fault) is retried, bounded by the processor's maxRetries.
      const status = error instanceof PermanentError ? 'error' : 'retry';
      return { status, reason: error.message };
    }
  }

  /** A withdrawal is cut off when the burn lands past the freeze boundary. */
  private isCutOffByFreeze(tx: Pick<TxRef, 'epochNumber' | 'checkpointNumber'>): boolean {
    if (!this.freeze) {
      return false;
    }
    return (
      tx.epochNumber > this.freeze.epochNumber ||
      (tx.epochNumber === this.freeze.epochNumber && tx.checkpointNumber > this.freeze.checkpointNumber)
    );
  }
}
