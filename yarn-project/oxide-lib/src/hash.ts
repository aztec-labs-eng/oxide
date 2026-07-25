// The single TS-side source of truth for the hashes the enclave signer and the oxide-client flows must agree on with
// Noir byte-for-byte. Drift is a signature-verification or nullifier-replay bug.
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

import { getWithdrawContentHash } from './content_hash.js';
import { APPROVED_SIGNERS_STORAGE_SLOT, BALANCES_STORAGE_SLOT } from './oxide_constants.gen.js';
import { OutboxWithdrawal, type PortalContext, type SecpPublicKey, splitSecpCoord } from './types.js';

/** Recompute the L2->L1 withdraw message hash this portal would emit for `withdrawal`. */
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
