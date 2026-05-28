import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec/constants';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { BlockHash } from '@aztec/stdlib/block';
import type { TxEffect } from '@aztec/stdlib/tx';

import { TEEMetadata } from './types.js';

/** DA tags: must match those in `contracts/app/asserted_token_contract/src/da.nr`. */
const TEE_NOTES_DA_TAG = sha256ToField([Buffer.from('oxideTeeNotes')]);
const TEE_REQUIRED_NULLIFIERS_DA_TAG = sha256ToField([Buffer.from('oxideTeeRequiredNullifiers')]);
const TEE_METADATA_DA_TAG = sha256ToField([Buffer.from('oxideTeeMetadata')]);
const TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG = sha256ToField([Buffer.from('oxideTeeWithdrawalMessageHashes')]);

/** Layout of each private log carrying a DA component (mirrors da.nr):
 *   fields[0]: note tagging (unused here)
 *   fields[1]: DA tag
 *   fields[2..]: payload
 */
const DA_TAG_INDEX = 1;
const DA_PAYLOAD_OFFSET = 2;

// TEEMetadata: pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, anchorBlockHash — see types.ts.
const METADATA_SERIALIZED_LEN = 5;

/**
 * Finds the unique private log in `effect` tagged with `daTag`. Throws if zero or more than one
 * match is found, since we mirror the Noir contract's "exactly one" invariant.
 */
function findTaggedDaComponentIndex(effect: TxEffect, daTag: Fr): number {
  let count = 0;
  let index = -1;
  for (let i = 0; i < effect.privateLogs.length; i++) {
    if (effect.privateLogs[i].fields[DA_TAG_INDEX].equals(daTag)) {
      count += 1;
      index = i;
    }
  }
  if (count !== 1) {
    throw new Error(`Expected exactly one DA component tagged ${daTag}, found ${count}`);
  }
  return index;
}

function findAllTaggedDaComponents(effect: TxEffect, daTag: Fr): Fr[] {
  const payload: Fr[] = [];
  for (const log of effect.privateLogs) {
    if (log.emittedLength > 1 && log.fields[DA_TAG_INDEX].equals(daTag)) {
      for (let i = DA_PAYLOAD_OFFSET; i < log.emittedLength; i++) {
        payload.push(log.fields[i]);
      }
    }
  }
  return payload;
}

/** Returns up to MAX_NOTE_HASHES_PER_TX tee notes from the effect. */
export function extractTeeNotes(effect: TxEffect): Fr[] {
  const allTeeNotes = findAllTaggedDaComponents(effect, TEE_NOTES_DA_TAG);
  return allTeeNotes.slice(0, MAX_NOTE_HASHES_PER_TX);
}

/** Returns up to MAX_NULLIFIERS_PER_TX required nullifiers from the effect. */
export function extractRequiredNullifiers(effect: TxEffect): Fr[] {
  const allRequiredNullifiers = findAllTaggedDaComponents(effect, TEE_REQUIRED_NULLIFIERS_DA_TAG);
  return allRequiredNullifiers.slice(0, MAX_NULLIFIERS_PER_TX);
}

/** Returns up to MAX_L2_TO_L1_MSGS_PER_TX withdrawal message hashes from the effect. */
export function extractWithdrawalMessageHashes(effect: TxEffect): Fr[] {
  const allWithdrawalMessageHashes = findAllTaggedDaComponents(effect, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG);
  return allWithdrawalMessageHashes.slice(0, MAX_L2_TO_L1_MSGS_PER_TX);
}

/** Deserialises the TEEMetadata struct from its metadata DA log. Field order matches `TEEMetadata`
 *  in `types.ts` and `da::TEEMetadata` in the L2 contract: each k1 coordinate is split into a
 *  (hi, lo) pair of 128-bit-bounded fields, followed by the anchor block hash. */
export function extractMetadata(effect: TxEffect): TEEMetadata {
  const index = findTaggedDaComponentIndex(effect, TEE_METADATA_DA_TAG);
  const fields = effect.privateLogs[index].fields;
  const [pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, anchorBlockHash] = fields.slice(
    DA_PAYLOAD_OFFSET,
    DA_PAYLOAD_OFFSET + METADATA_SERIALIZED_LEN,
  );
  return new TEEMetadata(pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, new BlockHash(anchorBlockHash));
}
