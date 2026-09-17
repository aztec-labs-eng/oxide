import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { TxHash } from '@aztec/stdlib/tx';

import { type OxidePortalContract, completeWithdrawalOperation, decodeWithdrawalOperation } from '@oxide/l1-contracts';
import { resolveBurnCheckpointArchive } from '@oxide/oxide-client/archive_ref.js';
import { buildWithdrawalCompletion } from '@oxide/oxide-client/atlatl/withdrawal_completion.js';
import type { ChainDataSource } from '@oxide/oxide-client/chain_data_source.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import type { TeeSigner, WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import type { Hex } from 'viem';

import type { PendingL1Operation } from '../state/types.js';

/** Whether the broadcast tx's withdrawal message has reached the Outbox. */
export type OutboxStatus = 'ready' | 'waiting' | 'unrecoverable';

/**
 * Completes an operation condition by `MessageInOutbox`.
 *
 * Completion consists of:
 * 1. Getting the L2 to L1 message witness,
 * 2. getting a finalization singature from a TEE.
 */
export class WithdrawalCompletion {
  constructor(
    private readonly chain: ChainDataSource,
    private readonly portal: OxidePortalContract,
    private readonly l2Token: AztecAddress,
    private readonly signer: TeeSigner,
  ) {}

  /** The `MESSAGE_IN_OUTBOX` gate. Costs one witness lookup; no tx-effect read and no enclave call. */
  async outboxStatus(operation: PendingL1Operation): Promise<OutboxStatus> {
    let withdrawal: WithdrawalRecord;
    try {
      ({ withdrawal } = decodeWithdrawalOperation(operation.calldata));
    } catch {
      // A broadcast's calldata is immutable, so one that carries no withdrawal never becomes completable.
      return 'unrecoverable';
    }
    try {
      // Derived from the preimage alone, so a hash the burn tx never emitted simply has no membership witness.
      const messageHash = computeL2ToL1MessageHash({
        l2Sender: this.l2Token,
        l1Recipient: this.portal.address,
        content: getWithdrawContentHash(
          withdrawal.l1Recipient,
          withdrawal.amount,
          withdrawal.processorTip,
          withdrawal.proverTip,
          withdrawal.randomness,
        ),
        rollupVersion: new Fr(await this.portal.getRollupVersion()),
        chainId: new Fr(this.portal.getChainId()),
      });
      const witness = await this.chain.getL2ToL1MembershipWitness(TxHash.fromString(operation.l2TxHash), messageHash);
      return witness ? 'ready' : 'waiting';
    } catch {
      return 'waiting';
    }
  }

  /**
   * The calldata to execute. Rebuilt on every attempt, so a witness built at one partial-proof depth is never
   * reused at another, and nothing is persisted.
   */
  async resolveCalldata(operation: PendingL1Operation): Promise<Hex> {
    const { withdrawal } = decodeWithdrawalOperation(operation.calldata);
    const txHash = TxHash.fromString(operation.l2TxHash);
    const archiveRoot = await resolveBurnCheckpointArchive(this.chain, txHash);
    const completion = await buildWithdrawalCompletion(this.ctx(), { txHash, archiveRoot, withdrawal });
    return completeWithdrawalOperation(operation.calldata, completion);
  }

  private ctx() {
    return { chain: this.chain, portal: this.portal, l2Token: this.l2Token, signer: this.signer };
  }
}
