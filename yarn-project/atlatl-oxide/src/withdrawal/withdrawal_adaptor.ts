import { Fr } from '@aztec/aztec.js/fields';
import { RollupContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { PlainWithdrawalSubsidyManagerAbi } from '@oxide/l1-contracts/artifacts.js';
import { FrozenEvent, OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { buildWithdrawalPortalCalldata } from '@oxide/oxide-client/atlatl/process_withdrawal_request.js';
import { PermanentError } from '@oxide/oxide-client/errors.js';
import { computeSiloedWithdrawalTag, extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
import { getWithdrawAndExecuteContentHash } from '@oxide/oxide-lib/content_hash.js';
import { decodePlainWithdrawalPayload, encodePlainRelayerPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BuildPortalCalldataResult,
  DecodedMessage,
  DiscoveredMessage,
  ObservedTx,
  PortalAdaptor,
  TxRef,
  WithdrawalPortalContext,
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
    /** Siloed tag identifying this portal's withdrawal logs. */
    private readonly siloedWithdrawalTag: Fr,
    /** Freeze boundary the adaptor gates against. Undefined until the portal freezes. */
    private freeze: FreezeBoundary | undefined,
    private readonly plainWithdrawalExecutor: string,
    private readonly operationExecutor: string,
    private readonly plainWithdrawalSubsidyManager: EthAddress,
    private readonly resolvePayload: (contentHash: Fr, payloadHash: Fr) => Promise<Buffer | undefined>,
  ) {}

  static async create(
    node: AztecNode,
    portal: OxidePortalContract,
    rollup: RollupContract,
    signer: TeeSigner,
    plainWithdrawalExecutor: string,
    operationExecutor: string,
    plainWithdrawalSubsidyManager: EthAddress,
    resolvePayload: (contentHash: Fr, payloadHash: Fr) => Promise<Buffer | undefined>,
  ): Promise<WithdrawalAdaptor> {
    const siloedWithdrawalTag = await computeSiloedWithdrawalTag(await portal.getL2Portal());
    const adaptor = new WithdrawalAdaptor(
      node,
      portal,
      rollup,
      signer,
      siloedWithdrawalTag,
      undefined,
      plainWithdrawalExecutor,
      operationExecutor,
      plainWithdrawalSubsidyManager,
      resolvePayload,
    );
    await adaptor.assertPlainWithdrawalSubsidyManager();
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
        throw new PermanentError('Withdrawal prover tip exceeds the withdrawal amount.');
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
      relayerTip: 0n,
      proverTip: withdrawal.proverTip,
      withdrawalIndex,
    }));
  }

  async buildPortalCalldata(
    tx: TxRef,
    message: DiscoveredMessage,
    portalContext: WithdrawalPortalContext,
  ): Promise<BuildPortalCalldataResult> {
    try {
      // Re-check the freeze boundary against the current snapshot rather than the one seen at discovery:
      // a freeze can land between a withdrawal's discovery and its finalization.
      if (this.isCutOffByFreeze(tx)) {
        return { status: 'error', reason: `Withdrawal in epoch ${tx.epochNumber} was cut off by the freeze` };
      }

      const archiveRoot = await this.rollup.archiveAt(tx.checkpointNumber);
      // The membership proof resolves this archive, whose checkpoint-end block must be on the node.
      const checkpointEndBlock = await this.node.getBlockData({ archive: archiveRoot });
      if (!checkpointEndBlock) {
        return { status: 'retry', reason: 'Archive reference is not yet available' };
      }

      if (message.executor.toString().toLowerCase() !== this.plainWithdrawalExecutor.toLowerCase()) {
        return { status: 'error', reason: 'Automated relaying supports PlainWithdrawalExecutor only' };
      }
      const payload = await this.resolvePayload(message.content, message.userPayloadHash);
      if (!payload) {
        return { status: 'retry', reason: 'Committed withdrawal payload is unavailable' };
      }
      let plainPayload;
      try {
        plainPayload = decodePlainWithdrawalPayload(payload);
      } catch (error: any) {
        return { status: 'error', reason: `Invalid plain withdrawal payload: ${error.message}` };
      }
      if (plainPayload.recipient.isZero()) {
        return { status: 'error', reason: 'Plain withdrawal payload has a zero recipient' };
      }
      const relayerPayload = encodePlainRelayerPayload({
        tipRecipient: EthAddress.fromString(this.operationExecutor),
        subsidyManager: this.plainWithdrawalSubsidyManager,
      });
      const portalCalldata = await buildWithdrawalPortalCalldata(
        { portal: this.portal, chain: this.node, signer: this.signer, l2Token: portalContext.l2Portal },
        {
          txHash: tx.txHash,
          archiveRoot,
          withdrawalIndex: message.withdrawalIndex,
          messageIndexInTx: message.messageIndexInTx,
          userPayload: payload,
          relayerPayload,
        },
      );
      return {
        status: 'success',
        portalCalldata,
        relayerTip: plainPayload.relayerTip,
        screeningAddresses: [plainPayload.recipient],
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

  /** Refuse a configured manager unless it is bound to this exact Portal, asset, and plain executor. */
  private async assertPlainWithdrawalSubsidyManager(): Promise<void> {
    if (this.plainWithdrawalSubsidyManager.isZero()) {
      return;
    }
    const manager = {
      address: this.plainWithdrawalSubsidyManager.toString(),
      abi: PlainWithdrawalSubsidyManagerAbi,
    } as const;
    const [managerPortal, managerAsset, managerExecutor, asset] = await Promise.all([
      this.portal.client.readContract({ ...manager, functionName: 'PORTAL' }),
      this.portal.client.readContract({ ...manager, functionName: 'TOKEN' }),
      this.portal.client.readContract({ ...manager, functionName: 'EXECUTOR' }),
      this.portal.getUnderlying(),
    ]);
    if (
      managerPortal.toLowerCase() !== this.portal.address.toString().toLowerCase() ||
      managerAsset.toLowerCase() !== asset.toString().toLowerCase() ||
      managerExecutor.toLowerCase() !== this.plainWithdrawalExecutor.toLowerCase()
    ) {
      throw new Error(
        `Plain withdrawal subsidy manager ${this.plainWithdrawalSubsidyManager} is not compatible with this Portal.`,
      );
    }
  }
}
