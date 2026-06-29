import { TEEPortalAbi } from '@oxide/l1-contracts';
import { extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';

import {
  ObservedTx,
  ProverClaimResult,
  ProverPortalAdaptor,
} from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';
import { type Hex, getAbiItem, toFunctionSelector } from 'viem';

import { estimateProverClaimOperationGas } from './gas_model.js';

const WITHDRAW_OPERATION_SELECTOR: Hex = toFunctionSelector(getAbiItem({ abi: TEEPortalAbi, name: 'withdraw' }));

export class ProverClaimAdaptor implements ProverPortalAdaptor {
  buildProverClaims(tx: ObservedTx): ProverClaimResult[] {
    return extractWithdrawalMessages(tx.txEffect).map(withdrawal => ({
      content: getWithdrawContentHash(
        withdrawal.l1Recipient,
        withdrawal.amount,
        withdrawal.processorTip,
        withdrawal.proverTip,
        withdrawal.randomness,
      ),
      operationSelector: WITHDRAW_OPERATION_SELECTOR,
      operationGas: estimateProverClaimOperationGas(),
      proverTip: withdrawal.proverTip,
    }));
  }
}
