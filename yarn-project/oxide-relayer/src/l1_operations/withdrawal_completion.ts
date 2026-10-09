import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { resolveTxCheckpointArchive } from '@oxide/oxide-client/archive_ref.js';
import { buildWithdrawalPortalCalldata } from '@oxide/oxide-client/atlatl/process_finalization_request.js';
import type { ChainDataSource } from '@oxide/oxide-client/chain_data_source.js';
import { PermanentError } from '@oxide/oxide-client/errors.js';
import type { RegisteredTeeSigner } from '@oxide/oxide-client/types.js';
import { type WithdrawalInTx, verifyWithdrawalInTx } from '@oxide/oxide-client/withdrawal_in_tx.js';
import { decodePlainWithdrawalPayload, encodePlainRelayerPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import { decodeFinalizationRequest } from '@oxide/oxide-lib/withdrawal_finalization_request.js';

import type { Hex } from 'viem';

import type { PendingL1Operation } from '../state/types.js';

/** Whether the initiation tx's withdrawal message has reached the Outbox. */
export type OutboxStatus = 'ready' | 'waiting' | 'unrecoverable';

/**
 * Completes an operation condition by `MessageInOutbox`. The operation's stored calldata is the finalization request
 * that the wallet broadcast in the initiation tx: the finalization data of the withdrawal.
 *
 * Completion consists of:
 * 1. Getting the L2 to L1 message witness,
 * 2. getting a finalization signature from a TEE.
 */
export class WithdrawalCompletion {
  constructor(
    private readonly chain: ChainDataSource,
    private readonly portal: OxidePortalContract,
    private readonly l2Token: AztecAddress,
    private readonly signer: RegisteredTeeSigner,
    /** The only executor this relayer finalizes withdrawals for. */
    private readonly plainWithdrawalExecutor: EthAddress,
    /** Contract the executor pays the relayer tip to; it forwards the payout to the submitting relayer. */
    private readonly operationExecutor: EthAddress,
    /** Withdrawal subsidy the executor claims from, or zero to claim nothing. */
    private readonly withdrawalSubsidy: EthAddress,
  ) {}

  /** The `MESSAGE_IN_OUTBOX` gate. Costs one tx-effect read and one witness lookup; no enclave call. */
  async outboxStatus(operation: PendingL1Operation): Promise<OutboxStatus> {
    try {
      const withdrawal = this.#decodeRequest(operation);
      const { messageHash, messageIndexInTx } = await verifyWithdrawalInTx(
        this.chain,
        await this.#fetchPortalDomain(),
        withdrawal,
      );
      const witness = await this.chain.getL2ToL1MembershipWitness(withdrawal.txHash, messageHash, messageIndexInTx);
      return witness ? 'ready' : 'waiting';
    } catch (err) {
      // The request and the tx effect are immutable, so a request that does not decode or match can never become valid.
      return err instanceof PermanentError ? 'unrecoverable' : 'waiting';
    }
  }

  /**
   * The calldata to execute. Rebuilt on every attempt, so a witness built at one partial-proof depth is never
   * reused at another, and nothing is persisted.
   */
  async resolveCalldata(operation: PendingL1Operation): Promise<Hex> {
    const withdrawal = this.#decodeRequest(operation);
    const archiveRoot = await resolveTxCheckpointArchive(this.chain, withdrawal.txHash);
    return await buildWithdrawalPortalCalldata(
      { chain: this.chain, portal: this.portal, l2Token: this.l2Token, signer: this.signer },
      {
        withdrawal,
        archiveRoot,
        relayerPayload: encodePlainRelayerPayload({
          tipRecipient: this.operationExecutor,
          withdrawalSubsidy: this.withdrawalSubsidy,
        }),
      },
    );
  }

  /**
   * Decode the withdrawal that the operation requests. Rejects any request this relayer cannot finalize: a request for
   * another portal, a malformed request, or an executor whose payload this relayer does not support.
   */
  #decodeRequest(operation: PendingL1Operation): WithdrawalInTx {
    if (!operation.target.equals(this.portal.address)) {
      throw new PermanentError(`Finalization request targets ${operation.target}, not portal ${this.portal.address}`);
    }
    let withdrawal: WithdrawalInTx;
    try {
      withdrawal = {
        txHash: TxHash.fromString(operation.l2TxHash),
        finalizationData: decodeFinalizationRequest(operation.calldata),
      };
    } catch (error) {
      throw new PermanentError(`Tx ${operation.l2TxHash} broadcast a malformed finalization request: ${error}`);
    }
    if (!withdrawal.finalizationData.executor.equals(this.plainWithdrawalExecutor)) {
      throw new PermanentError(
        `Tx ${operation.l2TxHash} withdraws through unknown executor ${withdrawal.finalizationData.executor}`,
      );
    }
    try {
      decodePlainWithdrawalPayload(withdrawal.finalizationData.userPayload);
    } catch (error) {
      throw new PermanentError(`Tx ${operation.l2TxHash} requests an invalid plain withdrawal payload: ${error}`);
    }
    return withdrawal;
  }

  async #fetchPortalDomain() {
    return {
      l2Token: this.l2Token,
      l1Portal: this.portal.address,
      teeRegistry: this.signer.teeRegistry,
      rollupVersion: await this.portal.getRollupVersion(),
      l1ChainId: this.portal.getChainId(),
    };
  }
}
