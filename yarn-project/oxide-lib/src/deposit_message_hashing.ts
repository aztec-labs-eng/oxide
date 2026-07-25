// TS mirror of `oxide_token_lib/src/deposit_message_hashing.nr`.
import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { GrumpkinScalar } from '@aztec/foundation/curves/grumpkin';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import { siloNullifier } from '@aztec/stdlib/hash';
import { computeAppNullifierHidingKey } from '@aztec/stdlib/keys';
import { L1Actor, L1ToL2Message, L2Actor } from '@aztec/stdlib/messaging';

import { DOM_SEP__DEPOSIT_MESSAGE_NULLIFIER } from './oxide_constants.gen.js';
import { computeRecipientCommitment } from './recipient_commitment.js';
import type { PortalContext } from './types.js';

/** Everything a caller needs to reconstruct the L1->L2 message a `OxidePortal.deposit` call inserted into the inbox. */
export interface DepositMessagePreimage {
  sharedSecretSalt: Fr;
  recipient: AztecAddress;
  amount: bigint;
  messageLeafIndex: Fr;
}

/** L1 -> L2 deposit message content hash. Must match `OxidePortal.sol::deposit` byte-for-byte. The recipient
 *  commitment is not part of the content; it sits in the message's secretHash slot. */
export function getDepositMessageContentHash(amount: bigint): Fr {
  const selector = keccak256(Buffer.from('claim(uint256)')).subarray(0, 4);
  const bytes = Buffer.concat([selector, new Fr(amount).toBuffer()]);
  return sha256ToField([bytes]);
}

/** Recompute the L1->L2 deposit message hash, pinning a proof or signature to the exact deposit it refers to. */
export async function computeDepositMessageHash(portal: PortalContext, preimage: DepositMessagePreimage): Promise<Fr> {
  const recipientCommitment = await computeRecipientCommitment(preimage.sharedSecretSalt, preimage.recipient);
  const message = new L1ToL2Message(
    new L1Actor(portal.l1Portal, Number(portal.l1ChainId)),
    new L2Actor(portal.l2Portal, Number(portal.rollupVersion)),
    getDepositMessageContentHash(preimage.amount),
    recipientCommitment,
    preimage.messageLeafIndex,
  );
  return message.hash();
}

/**
 * Recompute the siloed nullifier the token contract would emit if it ever consumed the deposit's L1->L2 message.
 * The caller must have validated that `masterNullifierHidingKey` belongs to the recipient committed in the message.
 */
export async function computeSiloedDepositMessageNullifier(
  l2Portal: AztecAddress,
  messageHash: Fr,
  masterNullifierHidingKey: GrumpkinScalar,
): Promise<Fr> {
  const appNullifierHidingKey = await computeAppNullifierHidingKey(masterNullifierHidingKey, l2Portal);
  const innerNullifier = await poseidon2HashWithSeparator(
    [messageHash, appNullifierHidingKey],
    DOM_SEP__DEPOSIT_MESSAGE_NULLIFIER,
  );
  return await siloNullifier(l2Portal, innerNullifier);
}
