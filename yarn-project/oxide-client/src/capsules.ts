import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import type { Tuple } from '@aztec/foundation/serialize';
import { Capsule } from '@aztec/stdlib/tx';

import type { MAX_EFFECTS, MAX_EXITS, TEEMetadata } from '@oxide/tee/types.js';

export const SEED_CAPSULE_SLOT = sha256ToField([Buffer.from('ASSERTED_TOKEN::RANDOMNESS_SEED')]);
export const NOTE_SIGNATURE_CAPSULE_SLOT = sha256ToField([Buffer.from('ASSERTED_TOKEN::NOTE_SIGNATURE')]);
export const WITHDRAWAL_SIGNATURE_CAPSULE_SLOT = sha256ToField([Buffer.from('ASSERTED_TOKEN::WITHDRAWAL_SIGNATURE')]);
export const STRICT_MODE_CAPSULE_SLOT = sha256ToField([Buffer.from('ASSERTED_TOKEN::STRICT_MODE_CAPSULE_SLOT')]);
export const TEE_NOTES_DA_CAPSULE_KEY = sha256ToField([Buffer.from('oxideTeeNotesCapsuleKey')]);
export const TEE_REQUIRED_NULLIFIERS_DA_CAPSULE_KEY = sha256ToField([
  Buffer.from('oxideTeeRequiredNullifiersCapsuleKey'),
]);
export const TEE_METADATA_DA_CAPSULE_KEY = sha256ToField([Buffer.from('oxideTeeMetadataCapsuleKey')]);
export const TEE_EXIT_MESSAGE_HASHES_DA_CAPSULE_KEY = sha256ToField([
  Buffer.from('oxideTeeExitMessageHashesCapsuleKey'),
]);

export function buildSeedCapsule(contractAddress: AztecAddress): Capsule {
  return new Capsule(contractAddress, SEED_CAPSULE_SLOT, [Fr.random()]);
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

export function buildTeeNotesCapsule(contractAddress: AztecAddress, teeNotes: Tuple<Fr, typeof MAX_EFFECTS>): Capsule {
  return new Capsule(contractAddress, TEE_NOTES_DA_CAPSULE_KEY, teeNotes);
}

export function buildTeeRequiredNullifiersCapsule(
  contractAddress: AztecAddress,
  requiredNullifiers: Tuple<Fr, typeof MAX_EFFECTS>,
): Capsule {
  return new Capsule(contractAddress, TEE_REQUIRED_NULLIFIERS_DA_CAPSULE_KEY, requiredNullifiers);
}

export function buildTeeMetadataCapsule(contractAddress: AztecAddress, metadata: TEEMetadata): Capsule {
  return new Capsule(contractAddress, TEE_METADATA_DA_CAPSULE_KEY, metadata.toFields());
}

export function buildTeeExitMessageHashesCapsule(
  contractAddress: AztecAddress,
  exitMessageHashes: Tuple<Fr, typeof MAX_EXITS>,
): Capsule {
  return new Capsule(contractAddress, TEE_EXIT_MESSAGE_HASHES_DA_CAPSULE_KEY, exitMessageHashes);
}
