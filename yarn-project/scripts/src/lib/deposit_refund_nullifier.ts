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

export function computeDepositRefundNullifier(portalContext: PortalContext, deposit: DepositRefundRef): Promise<Fr> {
  const messageHash = computeDepositMessageHash(portalContext, {
    sharedSecretSalt: deposit.sharedSecretSalt,
    recipient: deposit.recipient,
    amount: deposit.amount,
    messageLeafIndex: new Fr(deposit.messageLeafIndex),
  });
  return computeSiloedDepositMessageNullifier(portalContext.l2Portal, messageHash, deposit.masterNullifierHidingKey);
}
