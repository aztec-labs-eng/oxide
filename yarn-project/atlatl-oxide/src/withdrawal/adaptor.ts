import { RollupContract } from '@aztec/ethereum/contracts';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalAbi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { buildProcessWithdrawalRequest } from '@oxide/oxide-client/atlatl/process_withdrawal_request.js';
import { extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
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
import { type Hex, getAbiItem, toFunctionSelector } from 'viem';

import { estimateWithdrawOperationGas } from './gas_model.js';

export const WITHDRAW_OPERATION_SELECTOR: Hex = toFunctionSelector(
  getAbiItem({ abi: OxidePortalAbi, name: 'withdraw' }),
);

export class WithdrawalAdaptor implements PortalAdaptor {
  constructor(
    private readonly node: AztecNode,
    private readonly portal: OxidePortalContract,
    private readonly rollup: RollupContract,
    private readonly signer: TeeSigner,
  ) {}

  decodeMessages(tx: ObservedTx): DecodedMessage[] {
    // TODO: Handle frozen withdrawals.
    const withdrawals = extractWithdrawalMessages(tx.txEffect);
    return withdrawals.map((withdrawal, withdrawalIndex) => ({
      operationSelector: WITHDRAW_OPERATION_SELECTOR,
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
      withdrawalIndex,
    }));
  }

  async buildProcessData(
    tx: TxRef,
    withdrawalIndex: number,
    portalContext: PortalContext,
  ): Promise<BuildProcessDataResult> {
    try {
      const latestBlock = await this.node.getBlockNumber();
      if (tx.blockNumber >= latestBlock) {
        // The archive reference is required for the TEE to validate the withdrawal. It becomes available only after the
        // archive has advanced at least one block beyond the block containing the withdrawal.
        return { status: 'retry', reason: 'Archive reference is not yet available' };
      }

      const archiveRoot = await this.rollup.archiveAt(tx.checkpointNumber);
      const request = await buildProcessWithdrawalRequest(
        { portal: this.portal, node: this.node, signer: this.signer, l2Token: portalContext.l2Portal },
        { txHash: tx.txHash, archiveRoot, withdrawalIndex },
      );
      return {
        status: 'success',
        processData: request.processData,
        operationGas: estimateWithdrawOperationGas(request.processData),
      };
    } catch (error: any) {
      // TODO: Return 'retry' if the error is unexpected (e.g. network error). And only return 'error' if the error is
      // known (e.g. TEE refuses to sign the withdrawal).
      return { status: 'error', reason: error.message };
    }
  }
}
