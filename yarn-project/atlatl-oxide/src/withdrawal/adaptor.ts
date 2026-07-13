import { RollupContract } from '@aztec/ethereum/contracts';
import { createLogger } from '@aztec/foundation/log';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { FrozenEvent, OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { encodeWithdrawPolicyData } from '@oxide/oxide-client/atlatl/policy_data.js';
import {
  buildProcessRefundWithdrawalRequest,
  buildProcessWithdrawalRequest,
} from '@oxide/oxide-client/atlatl/process_withdrawal_request.js';
import { extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
import { REFUND_WITHDRAWAL_SELECTOR, WITHDRAW_SELECTOR } from '@oxide/oxide-client/selectors.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BuildProcessDataResult,
  DecodedMessage,
  ObservedTx,
  PortalAdaptor,
  PortalContext,
  TxRef,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import type { Hex, WatchContractEventReturnType } from 'viem';

export class WithdrawalAdaptor implements PortalAdaptor {
  private readonly log = createLogger('atlatl:withdrawal-adaptor');
  private unwatch?: WatchContractEventReturnType;

  private constructor(
    private readonly node: AztecNode,
    private readonly portal: OxidePortalContract,
    private readonly rollup: RollupContract,
    private readonly signer: TeeSigner,
    /** Freeze snapshot the adaptor routes against. Undefined until the portal freezes. */
    private freeze: FrozenEvent | undefined,
  ) {}

  static async create(
    node: AztecNode,
    portal: OxidePortalContract,
    rollup: RollupContract,
    signer: TeeSigner,
  ): Promise<WithdrawalAdaptor> {
    let freeze;
    if (await portal.isFrozen()) {
      // Reads the current freeze snapshot.
      const [checkpointNumber, epochNumber, archive] = await Promise.all([
        portal.getFreezeCheckpointNumber(),
        portal.getFreezeEpochNumber(),
        portal.getFreezeArchive(),
      ]);
      freeze = { checkpointNumber, epochNumber, archive };
    }

    const adaptor = new WithdrawalAdaptor(node, portal, rollup, signer, freeze);
    if (!freeze) {
      // Subscribes to its one-shot `Frozen` event so freeze-epoch withdrawals route to the refund path.
      adaptor.unwatch = portal.listenToFrozen(event => {
        adaptor.freeze = event;
        adaptor.unwatch?.();
        adaptor.unwatch = undefined;
      });
    }
    return adaptor;
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
  }

  decodeMessages(tx: ObservedTx): DecodedMessage[] {
    const operationSelector = this.operationSelectorFor(tx);
    if (operationSelector === undefined) {
      return [];
    }
    let withdrawals;
    try {
      withdrawals = extractWithdrawalMessages(tx.txEffect);
    } catch (error) {
      // A log carrying the withdrawal tag but a malformed payload can't be decoded. Ignore the tx.
      this.log.warn(`Ignoring tx ${tx.txEffect.txHash}: failed to decode withdrawal messages: ${error}`);
      return [];
    }
    return withdrawals.map((withdrawal, withdrawalIndex) => ({
      operationSelector,
      content: getWithdrawContentHash(
        withdrawal.l1Recipient,
        withdrawal.amount,
        withdrawal.processorTip,
        withdrawal.proverTip,
        withdrawal.randomness,
      ),
      l1Recipient: withdrawal.l1Recipient,
      processorTip: withdrawal.processorTip,
      proverTip: withdrawal.proverTip,
      policyData: encodeWithdrawPolicyData(
        withdrawal.l1Recipient,
        withdrawal.amount - withdrawal.processorTip - withdrawal.proverTip,
      ),
      withdrawalIndex,
    }));
  }

  async buildProcessData(
    tx: TxRef,
    message: DecodedMessage,
    portalContext: PortalContext,
  ): Promise<BuildProcessDataResult> {
    try {
      // Re-derive the operation from the current freeze snapshot rather than trusting the selector
      // decided at discovery: a freeze can land between a live withdrawal's discovery and its
      // finalization, diverting it onto the refund path.
      const operationSelector = this.operationSelectorFor(tx);
      if (operationSelector === undefined) {
        return { status: 'error', reason: `Withdrawal in epoch ${tx.epochNumber} was cut off by the freeze` };
      }

      if (operationSelector === REFUND_WITHDRAWAL_SELECTOR) {
        return await this.buildRefundProcessData(tx, message.withdrawalIndex, portalContext);
      }

      const latestBlock = await this.node.getBlockNumber();
      if (tx.blockNumber >= latestBlock) {
        // The archive reference is required for the TEE to validate the withdrawal. It becomes available only after the
        // archive has advanced at least one block beyond the block containing the withdrawal.
        return { status: 'retry', reason: 'Archive reference is not yet available' };
      }

      const archiveRoot = await this.rollup.archiveAt(tx.checkpointNumber);
      const request = await buildProcessWithdrawalRequest(
        { portal: this.portal, node: this.node, signer: this.signer, l2Token: portalContext.l2Portal },
        { txHash: tx.txHash, archiveRoot, withdrawalIndex: message.withdrawalIndex },
      );
      return {
        status: 'success',
        processData: request.processData,
        operationSelector,
      };
    } catch (error: any) {
      // TODO: Return 'retry' if the error is unexpected (e.g. network error). And only return 'error' if the error is
      // known (e.g. TEE refuses to sign the withdrawal).
      return { status: 'error', reason: error.message };
    }
  }

  /** Selector for a withdrawal burned in `tx`, or undefined if the freeze cut it off. */
  private operationSelectorFor(tx: Pick<TxRef, 'epochNumber' | 'checkpointNumber'>): Hex | undefined {
    if (!this.freeze || tx.epochNumber < this.freeze.epochNumber) {
      return WITHDRAW_SELECTOR;
    }
    if (tx.epochNumber === this.freeze.epochNumber && tx.checkpointNumber <= this.freeze.checkpointNumber) {
      return REFUND_WITHDRAWAL_SELECTOR;
    }
    return undefined;
  }

  private async buildRefundProcessData(
    tx: TxRef,
    withdrawalIndex: number,
    portalContext: PortalContext,
  ): Promise<BuildProcessDataResult> {
    const freeze = this.freeze!;
    // The refund proof resolves the freeze archive, which needs the witness-reference block (freeze
    // checkpoint end + 1). Right after a freeze the L2 tip can still sit at the freeze checkpoint, so
    // retry until that successor block exists.
    const checkpointEndBlock = await this.node.getBlockByArchive(freeze.archive);
    if (!checkpointEndBlock) {
      return { status: 'retry', reason: 'Freeze archive block is not yet available' };
    }
    const latestBlock = await this.node.getBlockNumber();
    if (latestBlock <= checkpointEndBlock.number) {
      return { status: 'retry', reason: 'Freeze witness-reference block is not yet produced' };
    }

    const request = await buildProcessRefundWithdrawalRequest(
      { portal: this.portal, node: this.node, signer: this.signer, l2Token: portalContext.l2Portal },
      { txHash: tx.txHash, archiveRoot: freeze.archive, withdrawalIndex },
    );
    return {
      status: 'success',
      processData: request.processData,
      operationSelector: REFUND_WITHDRAWAL_SELECTOR,
      rewardCheckpointNumber: freeze.checkpointNumber,
    };
  }
}
