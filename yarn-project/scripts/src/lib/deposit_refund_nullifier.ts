import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';
import type { PortalContext } from '@oxide/oxide-lib/types.js';

/** Deposit facts a recovery run recovers from chain events, enough to re-derive the deposit's refund nullifier. */
export interface DepositRefundRef {
  sharedSecretSalt: Fr;
  recipient: AztecAddress;
  amount: bigint;
  messageLeafIndex: bigint;
  masterNullifierHidingKey: GrumpkinScalar;
}

export async function portalContextOf(portal: OxidePortalContract): Promise<PortalContext> {
  const [l2Portal, rollupVersion] = await Promise.all([portal.getL2Portal(), portal.getRollupVersion()]);
  return { l1Portal: portal.address, l1ChainId: portal.getChainId(), l2Portal, rollupVersion };
}

/**
 * The portal's spent-marker for a deposit's refund. The frozen and unprocessed refund paths share one marker per
 * deposit, and both revert once it is set, so a recovery run reads it to skip deposits already refunded on L1 —
 * L2 claim state says nothing about an L1-side refund.
 */
export async function computeDepositRefundNullifier(
  portalContext: PortalContext,
  deposit: DepositRefundRef,
): Promise<Fr> {
  const messageHash = await computeDepositMessageHash(portalContext, {
    sharedSecretSalt: deposit.sharedSecretSalt,
    recipient: deposit.recipient,
    amount: deposit.amount,
    messageLeafIndex: new Fr(deposit.messageLeafIndex),
  });
  return computeSiloedDepositMessageNullifier(portalContext.l2Portal, messageHash, deposit.masterNullifierHidingKey);
}
