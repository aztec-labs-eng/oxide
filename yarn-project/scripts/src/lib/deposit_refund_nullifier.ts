import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec-labs/aztec.js/fields';

import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/enclave-lib/deposit_message_hashing.js';
import type { PortalDomain } from '@oxide/enclave-lib/types.js';

/** Deposit facts a recovery run recovers from chain events, enough to re-derive the deposit's refund nullifier. */
export interface DepositRefundRef {
  sharedSecretSalt: Fr;
  recipient: AztecAddress;
  amount: bigint;
  messageLeafIndex: bigint;
  masterNullifierHidingKey: GrumpkinScalar;
}

/**
 * The portal's spent-marker for a deposit's refund. The frozen and unprocessed refund paths share one marker per
 * deposit, and both revert once it is set, so a recovery run reads it to skip deposits already refunded on L1 —
 * L2 spend state says nothing about an L1-side refund.
 */
export async function computeDepositRefundNullifier(
  portalDomain: PortalDomain,
  deposit: DepositRefundRef,
): Promise<Fr> {
  const messageHash = await computeDepositMessageHash(portalDomain, {
    sharedSecretSalt: deposit.sharedSecretSalt,
    recipient: deposit.recipient,
    amount: deposit.amount,
    messageLeafIndex: new Fr(deposit.messageLeafIndex),
  });
  return computeSiloedDepositMessageNullifier(portalDomain.l2Token, messageHash, deposit.masterNullifierHidingKey);
}
