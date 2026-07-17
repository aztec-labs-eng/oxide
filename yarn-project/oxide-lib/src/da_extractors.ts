import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec/constants';
import { BlockHash } from '@aztec/stdlib/block';
import type { TxEffect } from '@aztec/stdlib/tx';

import {
  TEE_METADATA_DA_TAG,
  TEE_NOTES_DA_TAG,
  TEE_REQUIRED_NULLIFIERS_DA_TAG,
  TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
} from './oxide_constants.gen.js';
import { TEEMetadata } from './types.js';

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
    const log = effect.privateLogs[i];
    // The tag must sit in the emitted (blob-committed) prefix; a tag in unauthenticated padding does not count.
    if (log.emittedLength > DA_TAG_INDEX && log.fields[DA_TAG_INDEX].equals(daTag)) {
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
  const allTeeNotes = findAllTaggedDaComponents(effect, new Fr(TEE_NOTES_DA_TAG));
  return allTeeNotes.slice(0, MAX_NOTE_HASHES_PER_TX);
}

/** Returns up to MAX_NULLIFIERS_PER_TX required nullifiers from the effect. */
export function extractRequiredNullifiers(effect: TxEffect): Fr[] {
  const allRequiredNullifiers = findAllTaggedDaComponents(effect, new Fr(TEE_REQUIRED_NULLIFIERS_DA_TAG));
  return allRequiredNullifiers.slice(0, MAX_NULLIFIERS_PER_TX);
}

/** Returns up to MAX_L2_TO_L1_MSGS_PER_TX withdrawal message hashes from the effect. */
export function extractWithdrawalMessageHashes(effect: TxEffect): Fr[] {
  const allWithdrawalMessageHashes = findAllTaggedDaComponents(effect, new Fr(TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG));
  return allWithdrawalMessageHashes.slice(0, MAX_L2_TO_L1_MSGS_PER_TX);
}

export function extractMetadata(effect: TxEffect): TEEMetadata {
  const index = findTaggedDaComponentIndex(effect, new Fr(TEE_METADATA_DA_TAG));
  const log = effect.privateLogs[index];
  // The full payload must be emitted, otherwise we would read metadata from unauthenticated padding.
  if (log.emittedLength < DA_PAYLOAD_OFFSET + METADATA_SERIALIZED_LEN) {
    throw new Error(
      `Metadata DA log emits ${log.emittedLength} fields, need at least ${DA_PAYLOAD_OFFSET + METADATA_SERIALIZED_LEN}`,
    );
  }
  const [pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, anchorBlockHash] = log.fields.slice(
    DA_PAYLOAD_OFFSET,
    DA_PAYLOAD_OFFSET + METADATA_SERIALIZED_LEN,
  );
  return new TEEMetadata(pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, new BlockHash(anchorBlockHash));
}
