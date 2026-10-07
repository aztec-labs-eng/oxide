import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import { DomainSeparator } from '@aztec-labs/constants';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { computeL2ToL1MessageHash, deriveStorageSlotInMap, siloNoteHash, siloNullifier } from '@aztec-labs/stdlib/hash';
import { computeAppNullifierHidingKey } from '@aztec-labs/stdlib/keys';
import { L1Actor, L1ToL2Message, L2Actor } from '@aztec-labs/stdlib/messaging';

import { getRegisterSignerContentHash, getWithdrawContentHash } from './content_hash.js';
import {
  APPROVED_SIGNERS_STORAGE_SLOT,
  BALANCES_STORAGE_SLOT,
  PORTAL_CONSTANT_SECRET_HASH,
  TEE_REGISTRY_L2_RECIPIENT,
} from './oxide_constants.gen.js';
import { type OutboxWithdrawal, type PortalDomain, type SecpPublicKey, splitSecpCoord } from './types.js';

export function computeWithdrawMessageHash(portalDomain: PortalDomain, withdrawal: OutboxWithdrawal): Fr {
  return computeL2ToL1MessageHash({
    l2Sender: portalDomain.l2Token,
    l1Recipient: portalDomain.l1Portal,
    content: getWithdrawContentHash(
      withdrawal.executor,
      withdrawal.userPayloadHash,
      withdrawal.amount,
      withdrawal.proverTip,
      withdrawal.randomness,
    ),
    rollupVersion: new Fr(portalDomain.rollupVersion),
    chainId: new Fr(portalDomain.l1ChainId),
  });
}

export async function computeSiloedNoteHash(args: {
  amount: bigint;
  owner: AztecAddress;
  randomness: Fr;
  l2Portal: AztecAddress;
}) {
  const innerNoteHash = await poseidon2HashWithSeparator(
    [new Fr(args.amount), args.owner, BALANCES_STORAGE_SLOT, args.randomness],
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

/** The `approved_signers` map slot for `publicKey`, keyed by `poseidon2_hash([x_hi, x_lo, y_hi, y_lo])`. */
export async function computeSignerApprovalStorageSlot(publicKey: SecpPublicKey): Promise<Fr> {
  const x = splitSecpCoord(publicKey.x);
  const y = splitSecpCoord(publicKey.y);
  const signerKey = await poseidon2Hash([x.hi, x.lo, y.hi, y.lo]);
  return await deriveStorageSlotInMap(new Fr(APPROVED_SIGNERS_STORAGE_SLOT), signerKey);
}

export function computeSignerRegistrationMessageHash(
  portalDomain: Pick<PortalDomain, 'teeRegistry' | 'l1ChainId' | 'rollupVersion'>,
  publicKey: SecpPublicKey,
  leafIndex: Fr,
): Fr {
  return new L1ToL2Message(
    new L1Actor(portalDomain.teeRegistry, Number(portalDomain.l1ChainId)),
    new L2Actor(AztecAddress.fromBigIntUnsafe(TEE_REGISTRY_L2_RECIPIENT), Number(portalDomain.rollupVersion)),
    getRegisterSignerContentHash(publicKey),
    new Fr(PORTAL_CONSTANT_SECRET_HASH),
    leafIndex,
  ).hash();
}
