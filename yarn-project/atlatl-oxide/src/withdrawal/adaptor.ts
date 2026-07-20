import { RollupContract } from '@aztec/ethereum/contracts';
import { createLogger } from '@aztec/foundation/log';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { FrozenEvent, OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { encodeWithdrawPolicyData } from '@oxide/oxide-client/atlatl/policy_data.js';
import { buildProcessWithdrawalRequest } from '@oxide/oxide-client/atlatl/process_withdrawal_request.js';
import { extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
import { WITHDRAW_SELECTOR } from '@oxide/oxide-client/selectors.js';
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
import type { WatchContractEventReturnType } from 'viem';

/** The freeze snapshot fields the adaptor needs to gate withdrawals against the boundary. */
type FreezeBoundary = Pick<FrozenEvent, 'checkpointNumber' | 'epochNumber'>;

export class WithdrawalAdaptor implements PortalAdaptor {
  private readonly log = createLogger('atlatl:withdrawal-adaptor');
  private unwatch?: WatchContractEventReturnType;

  private constructor(
    private readonly node: AztecNode,
    private readonly portal: OxidePortalContract,
    private readonly rollup: RollupContract,
    private readonly signer: TeeSigner,
    /** Freeze boundary the adaptor gates against. Undefined until the portal freezes. */
    private freeze: FreezeBoundary | undefined,
  ) {}

  static async create(
    node: AztecNode,
    portal: OxidePortalContract,
    rollup: RollupContract,
    signer: TeeSigner,
  ): Promise<WithdrawalAdaptor> {
    let freeze;
    if (await portal.isFrozen()) {
      const [checkpointNumber, epochNumber] = await Promise.all([
        portal.getFreezeCheckpointNumber(),
        portal.getFreezeEpochNumber(),
      ]);
      freeze = { checkpointNumber, epochNumber };
    }

    const adaptor = new WithdrawalAdaptor(node, portal, rollup, signer, freeze);
    if (!freeze) {
      // Subscribes to its one-shot `Frozen` event so later withdrawals are gated against the freeze boundary.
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
    if (this.isCutOffByFreeze(tx)) {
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
      operationSelector: WITHDRAW_SELECTOR,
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

      const request = await buildProcessWithdrawalRequest(
        { portal: this.portal, node: this.node, signer: this.signer, l2Token: portalContext.l2Portal },
        { txHash: tx.txHash, archiveRoot, withdrawalIndex: message.withdrawalIndex },
      );
      return {
        status: 'success',
        processData: request.processData,
      };
    } catch (error: any) {
      // TODO: Return 'retry' if the error is unexpected (e.g. network error). And only return 'error' if the error is
      // known (e.g. TEE refuses to sign the withdrawal).
      return { status: 'error', reason: error.message };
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
