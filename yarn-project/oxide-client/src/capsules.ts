import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec/constants';
import { padArrayEnd } from '@aztec/foundation/collection';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Capsule } from '@aztec/stdlib/tx';

import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import { K1NoteSignature, OutboxWithdrawal, TEEMetadata } from '@oxide/oxide-lib/types.js';

const SEED_CAPSULE_SLOT = sha256ToField([Buffer.from('OXIDE_TOKEN::RANDOMNESS_SEED')]);
const TRANSFER_KEY_NONCE_CAPSULE_SLOT = sha256ToField([Buffer.from('OXIDE_TOKEN::TRANSFER_KEY_NONCE')]);
const NOTE_SIGNATURE_CAPSULE_SLOT = sha256ToField([Buffer.from('OXIDE_TOKEN::NOTE_SIGNATURE')]);
const WITHDRAWAL_SIGNATURE_CAPSULE_SLOT = sha256ToField([Buffer.from('OXIDE_TOKEN::WITHDRAWAL_SIGNATURE')]);
const STRICT_MODE_CAPSULE_SLOT = sha256ToField([Buffer.from('OXIDE_TOKEN::STRICT_MODE_CAPSULE_SLOT')]);
const TEE_NOTES_DA_CAPSULE_KEY = sha256ToField([Buffer.from('oxideTeeNotesCapsuleKey')]);
const TEE_REQUIRED_NULLIFIERS_DA_CAPSULE_KEY = sha256ToField([Buffer.from('oxideTeeRequiredNullifiersCapsuleKey')]);
const TEE_METADATA_DA_CAPSULE_KEY = sha256ToField([Buffer.from('oxideTeeMetadataCapsuleKey')]);
const TEE_WITHDRAWAL_MESSAGE_HASHES_DA_CAPSULE_KEY = sha256ToField([
  Buffer.from('oxideTeeWithdrawalMessageHashesCapsuleKey'),
]);

export function buildSeedCapsule(contractAddress: AztecAddress): Capsule {
  return new Capsule(contractAddress, SEED_CAPSULE_SLOT, [Fr.random()]);
}

/**
 * Transfer-key nonce capsule: `transfer` publishes this nonce as a private log with no payload, which is what lets the
 * sender reopen the `Transfer` log it sealed for the recipient. The protocol silos a private log's first field with
 * the contract address before publishing it, so what lands on chain is `computeSiloedPrivateLogFirstField(token,
 * nonce)`; a sender that derives its ephemeral-key draw from that value plus its own keys can regenerate the sealing
 * secret after losing local state, and to everyone else the field is meaningless. Attach it on the transfer whose
 * memo must stay readable to its sender, with a nonce that is random per transfer: a constant would mark every
 * transfer of this token on chain. Omit the capsule on a transfer that needs no escrow, which publishes nothing.
 *
 * Rejects a zero nonce rather than building a capsule around it. Zero is the sentinel the contract reads as "no
 * escrow", so a caller arriving here with an unset nonce would attach a capsule, watch the transfer succeed, and
 * learn only much later, when the memo proved unrecoverable, that nothing was ever published. Throwing puts that
 * failure at the call site instead.
 */
export function buildTransferKeyNonceCapsule(contractAddress: AztecAddress, nonce: Fr): Capsule {
  if (nonce.isZero()) {
    throw new Error('transfer-key nonce must be non-zero: the contract reads a zero nonce as "no escrow"');
  }
  return new Capsule(contractAddress, TRANSFER_KEY_NONCE_CAPSULE_SLOT, [nonce]);
}

export async function buildNoteSignatureCapsule(
  contractAddress: AztecAddress,
  noteRandomness: Fr,
  signature: K1NoteSignature,
): Promise<Capsule> {
  const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, noteRandomness]);
  return new Capsule(contractAddress, slot, [signature.sLo, signature.sHi, signature.rLo, signature.rHi]);
}

export async function buildWithdrawalSignatureCapsule(
  contractAddress: AztecAddress,
  withdrawal: OutboxWithdrawal,
  signature: K1NoteSignature,
): Promise<Capsule> {
  const contentHash = getWithdrawContentHash(
    withdrawal.l1Recipient,
    withdrawal.amount,
    withdrawal.processorTip,
    withdrawal.proverTip,
    withdrawal.randomness,
  );
  const slot = await poseidon2Hash([WITHDRAWAL_SIGNATURE_CAPSULE_SLOT, contentHash]);
  return new Capsule(contractAddress, slot, [signature.sLo, signature.sHi, signature.rLo, signature.rHi]);
}

/**
 * Strict-mode capsule: when present, the contract aborts if a per-note signature
 * capsule is missing instead of silently substituting zeros. Attach this on tx
 * submission so a misconfigured TEE flow fails loudly; omit it on the pre-submit
 * simulate that we use to collect offchain effects (signatures aren't known yet).
 */
export function buildStrictModeCapsule(contractAddress: AztecAddress): Capsule {
  return new Capsule(contractAddress, STRICT_MODE_CAPSULE_SLOT, [Fr.ONE]);
}

export function buildTeeNotesCapsule(contractAddress: AztecAddress, teeNotes: Fr[]): Capsule {
  return new Capsule(contractAddress, TEE_NOTES_DA_CAPSULE_KEY, [
    ...padArrayEnd(teeNotes, Fr.zero(), MAX_NOTE_HASHES_PER_TX),
    new Fr(teeNotes.length),
  ]);
}

export function buildTeeRequiredNullifiersCapsule(contractAddress: AztecAddress, requiredNullifiers: Fr[]): Capsule {
  return new Capsule(contractAddress, TEE_REQUIRED_NULLIFIERS_DA_CAPSULE_KEY, [
    ...padArrayEnd(requiredNullifiers, Fr.zero(), MAX_NULLIFIERS_PER_TX),
    new Fr(requiredNullifiers.length),
  ]);
}

export function buildTeeMetadataCapsule(contractAddress: AztecAddress, metadata: TEEMetadata): Capsule {
  return new Capsule(contractAddress, TEE_METADATA_DA_CAPSULE_KEY, metadata.toFields());
}

export function buildTeeWithdrawalMessageHashesCapsule(
  contractAddress: AztecAddress,
  withdrawalMessageHashes: Fr[],
): Capsule {
  return new Capsule(contractAddress, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_CAPSULE_KEY, [
    ...padArrayEnd(withdrawalMessageHashes, Fr.zero(), MAX_L2_TO_L1_MSGS_PER_TX),
    new Fr(withdrawalMessageHashes.length),
  ]);
}
