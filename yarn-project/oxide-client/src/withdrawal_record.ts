import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { BlockHash } from '@aztec/stdlib/block';
import type { TxHash } from '@aztec/stdlib/tx';

import { extractMetadata } from '@oxide/oxide-lib/da_extractors.js';
import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import type { ChainDataSource } from './chain_data_source.js';
import { PermanentError } from './errors.js';
import type { WithdrawInitiation } from './utils/withdrawal.js';

/**
 * `OxideToken::Withdraw` as a wallet decodes it: Noir member names, integers as `bigint` and `EthAddress`
 * rebuilt from its field. The event is delivered to the withdrawer only, so syncing a fresh PXE re-finds
 * every withdrawal the wallet made, with everything an L1 finalisation needs.
 */
export interface DecodedWithdrawEvent {
  l1_recipient: EthAddress;
  amount: bigint;
  processor_tip: bigint;
  prover_tip: bigint;
  randomness: bigint;
  signature: { s_lo: bigint; s_hi: bigint; r_lo: bigint; r_hi: bigint };
}

/** Read a synced `Withdraw` event as the record a finalisation consumes. */
export function fromWithdrawEvent(event: DecodedWithdrawEvent): WithdrawalRecord {
  return {
    l1Recipient: event.l1_recipient,
    amount: event.amount,
    processorTip: event.processor_tip,
    proverTip: event.prover_tip,
    randomness: new Fr(event.randomness),
    signature: {
      sLo: new Fr(event.signature.s_lo),
      sHi: new Fr(event.signature.s_hi),
      rLo: new Fr(event.signature.r_lo),
      rHi: new Fr(event.signature.r_hi),
    },
  };
}

/** Pair the burn's `withdrawalIndex`-th withdrawal with the TEE signature the same index carries. */
export function fromInitiation(initiation: WithdrawInitiation, withdrawalIndex: number): WithdrawalRecord {
  const withdrawal = initiation.tokenOperation.withdrawals[withdrawalIndex];
  if (!withdrawal) {
    throw new PermanentError(
      `withdrawalIndex ${withdrawalIndex} out of range (operation has ${initiation.tokenOperation.withdrawals.length} withdrawals)`,
    );
  }
  const signature = initiation.signOutput.withdrawalSignatures[withdrawalIndex];
  if (!signature) {
    throw new PermanentError(`No withdrawal signature at index ${withdrawalIndex}`);
  }
  return { ...withdrawal, signature };
}

/**
 * The burn's operation anchor, read from its TEE metadata DA component. A finaliser holding only the record
 * needs it to anchor the finalisation signature, and it is the one part of the burn tx effect still read.
 */
export async function fetchAnchorBlockHash(
  chain: ChainDataSource,
  txHash: TxHash,
  l2Token: AztecAddress,
): Promise<BlockHash> {
  const indexedTxEffect = await chain.getTxEffect(txHash);
  if (!indexedTxEffect) {
    throw new Error(`Tx effect not found for hash ${txHash}`);
  }
  try {
    return (await extractMetadata(indexedTxEffect.data, l2Token)).anchorBlockHash;
  } catch (error) {
    // The metadata DA log is part of the immutable tx effect; failing to decode it can never become valid.
    throw new PermanentError(`Failed to extract metadata from tx ${txHash}: ${error}`);
  }
}
