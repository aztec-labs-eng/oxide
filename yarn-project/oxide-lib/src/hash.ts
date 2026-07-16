// Portal-message + claim-nullifier hash helpers.
//
// These rebuild the exact L2->L1 (withdraw) and L1->L2 (deposit-claim) messages a Portal
// `PortalContext` would emit, plus the siloed L2 claim nullifier `consume_l1_to_l2_message`
// would push. They live here so the signer, the Noir-side recomputations, and the oxide-client
// helpers all agree byte-for-byte on the formulas. Drift between any of those sites is a
// signature-verification or nullifier-replay bug, so there is exactly one source of truth.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { DomainSeparator } from '@aztec/constants';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import {
  computeL2ToL1MessageHash,
  computePublicDataTreeLeafSlot,
  deriveStorageSlotInMap,
  siloNoteHash,
  siloNullifier,
} from '@aztec/stdlib/hash';
import { computeAppNullifierHidingKey } from '@aztec/stdlib/keys';
import { L1Actor, L1ToL2Message, L2Actor, computeFeeJuiceMessageNullifier } from '@aztec/stdlib/messaging';

import { computeRecipientHash, getClaimContentHash, getWithdrawContentHash } from './content_hash.js';
import {
  APPROVED_SIGNERS_STORAGE_SLOT,
  BALANCES_STORAGE_SLOT,
  PORTAL_CONSTANT_SECRET,
  PORTAL_CONSTANT_SECRET_HASH,
} from './oxide_constants.gen.js';
import { OutboxWithdrawal, type PortalContext, type SecpPublicKey, splitSecpCoord } from './types.js';

/** Caller-supplied claim preimage for an L1->L2 deposit message: everything the L1 portal
 *  hashed into `recipientHash` at deposit time, plus the inbox leaf index. */
export interface ClaimPreimage {
  messageSecret: Fr;
  recipient: AztecAddress;
  amount: bigint;
  messageLeafIndex: Fr;
}

/**
 * Recompute the L2->L1 withdraw message hash this portal would emit for `withdrawal`. The signer uses
 * this to verify a burn tx's emitted L2->L1 messages cover the withdrawal it's about to attest, and to
 * derive the outbox leaf the L1 portal will rebuild at finalization.
 */
export function computeWithdrawMessageHash(portal: PortalContext, withdrawal: OutboxWithdrawal): Fr {
  return computeL2ToL1MessageHash({
    l2Sender: portal.l2Portal,
    l1Recipient: portal.l1Portal,
    content: getWithdrawContentHash(
      withdrawal.l1Recipient,
      withdrawal.amount,
      withdrawal.processorTip,
      withdrawal.proverTip,
      withdrawal.randomness,
    ),
    rollupVersion: new Fr(portal.rollupVersion),
    chainId: new Fr(portal.l1ChainId),
  });
}

/**
 * Recompute the L1->L2 deposit message hash this portal would have inserted into the inbox when
 * the depositor called `OxidePortal.deposit(recipientHash, amount)`. Used by the deposit-claim and
 * frozen-deposit-refund flows to pin a proof / signature to the exact deposit they refer to.
 */
export function computeClaimMessageHash(portal: PortalContext, claim: ClaimPreimage): Fr {
  const recipientHash = computeRecipientHash(claim.messageSecret, claim.recipient);
  const contentHash = getClaimContentHash(recipientHash, claim.amount);
  const message = new L1ToL2Message(
    new L1Actor(portal.l1Portal, Number(portal.l1ChainId)),
    new L2Actor(portal.l2Portal, Number(portal.rollupVersion)),
    contentHash,
    // TODO(GK-759): Restore nullifier unlinkability.
    new Fr(PORTAL_CONSTANT_SECRET_HASH),
    claim.messageLeafIndex,
  );
  return message.hash();
}

/**
 * Recompute the siloed L2 claim nullifier that `OxideTokenContract::claim` would emit if it
 * ever consumed `claim`'s L1->L2 message. The L2 nullifier-tree value the frozen-deposit-escape-
 * door circuit's non-membership check is taken against, and the value the deposit-claim flow folds
 * into `requiredNullifiers` so the operation's signature is bound to the exact deposit consumed.
 */
export async function computeClaimMessageNullifier(l2Portal: AztecAddress, messageHash: Fr): Promise<Fr> {
  // TODO(GK-759): Restore nullifier unlinkability.
  // The fee-juice helper hashes the same `[messageHash, secret]` preimage the token contract
  // nullifies with; silo it to the token contract like `consume_l1_to_l2_message` does.
  const innerNullifier = await computeFeeJuiceMessageNullifier(messageHash, new Fr(PORTAL_CONSTANT_SECRET));
  return await siloNullifier(l2Portal, innerNullifier);
}

export async function computeSiloedNoteHash(args: {
  amount: Fr;
  owner: AztecAddress;
  randomness: Fr;
  l2Portal: AztecAddress;
}) {
  const innerNoteHash = await poseidon2HashWithSeparator(
    [args.amount, args.owner, BALANCES_STORAGE_SLOT, args.randomness],
    DomainSeparator.NOTE_HASH,
  );
  return siloNoteHash(args.l2Portal, innerNoteHash);
}

export async function computeNoteNullifier(
  provenNoteHash: Fr,
  contractAddress: AztecAddress,
  masterNullifierHidingKey: GrumpkinScalar,
): Promise<Fr> {
  const appNullifierHidingKey = await computeAppNullifierHidingKey(masterNullifierHidingKey, contractAddress);
  const innerNullifier = await poseidon2HashWithSeparator(
    [provenNoteHash, appNullifierHidingKey],
    DomainSeparator.NOTE_NULLIFIER,
  );
  return await siloNullifier(contractAddress, innerNullifier);
}

export async function computeSignerApprovalLeafSlot(tokenAddress: AztecAddress, publicKey: SecpPublicKey) {
  const x = splitSecpCoord(publicKey.x);
  const y = splitSecpCoord(publicKey.y);
  const signerKey = await poseidon2Hash([x.hi, x.lo, y.hi, y.lo]);
  const innerStorageSlot = await deriveStorageSlotInMap(new Fr(APPROVED_SIGNERS_STORAGE_SLOT), signerKey);
  return await computePublicDataTreeLeafSlot(tokenAddress, innerStorageSlot);
}
