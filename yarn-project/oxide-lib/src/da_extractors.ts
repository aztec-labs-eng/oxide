import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec/constants';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';
import { SiloedTag, Tag } from '@aztec/stdlib/logs';
import type { TxEffect } from '@aztec/stdlib/tx';

import {
  TEE_METADATA_DA_TAG,
  TEE_NOTES_DA_TAG,
  TEE_REQUIRED_NULLIFIERS_DA_TAG,
  TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
} from './oxide_constants.gen.js';
import { TEEMetadata } from './types.js';

/** Layout of each private log carrying a DA component (mirrors da.nr):
 *   fields[0]: DA tag, siloed by the protocol with the emitting contract
 *   fields[1..]: payload
 */
const DA_TAG_INDEX = 0;
const DA_PAYLOAD_OFFSET = 1;

// TEEMetadata: pubKeyXHi, pubKeyXLo, pubKeyYHi, pubKeyYLo, anchorBlockHash — see types.ts.
const METADATA_SERIALIZED_LEN = 5;

/**
 * Siloed first-field tag under which `contractAddress` publishes DA component `daTag`. Matching it proves the
 * log was emitted by that contract, so a co-executing contract's log can't be read as this one's DA.
 */
function computeSiloedDaTag(contractAddress: AztecAddress, daTag: bigint): Promise<Fr> {
  return SiloedTag.computeFromTagAndApp(new Tag(new Fr(daTag)), contractAddress).then(siloed => siloed.value);
}

/**
 * Finds the unique private log in `effect` carrying `siloedTag`. Throws if zero or more than one match is
 * found, since we mirror the Noir contract's "exactly one" invariant.
 */
function findTaggedDaComponentIndex(effect: TxEffect, siloedTag: Fr): number {
  let count = 0;
  let index = -1;
  for (let i = 0; i < effect.privateLogs.length; i++) {
    const log = effect.privateLogs[i];
    // The tag must sit in the emitted (blob-committed) prefix; a tag in unauthenticated padding does not count.
    if (log.emittedLength > DA_TAG_INDEX && log.fields[DA_TAG_INDEX].equals(siloedTag)) {
      count += 1;
      index = i;
    }
  }
  if (count !== 1) {
    throw new Error(`Expected exactly one DA component tagged ${siloedTag}, found ${count}`);
  }
  return index;
}

function findAllTaggedDaComponents(effect: TxEffect, siloedTag: Fr): Fr[] {
  const payload: Fr[] = [];
  for (const log of effect.privateLogs) {
    if (log.emittedLength > DA_TAG_INDEX && log.fields[DA_TAG_INDEX].equals(siloedTag)) {
      for (let i = DA_PAYLOAD_OFFSET; i < log.emittedLength; i++) {
        payload.push(log.fields[i]);
      }
    }
  }
  return payload;
}

/** Returns up to MAX_NOTE_HASHES_PER_TX tee notes emitted by `l2Token` in the effect. */
export async function extractTeeNotes(effect: TxEffect, l2Token: AztecAddress): Promise<Fr[]> {
  const siloedTag = await computeSiloedDaTag(l2Token, TEE_NOTES_DA_TAG);
  return findAllTaggedDaComponents(effect, siloedTag).slice(0, MAX_NOTE_HASHES_PER_TX);
}

/** Returns up to MAX_NULLIFIERS_PER_TX required nullifiers emitted by `l2Token` in the effect. */
export async function extractRequiredNullifiers(effect: TxEffect, l2Token: AztecAddress): Promise<Fr[]> {
  const siloedTag = await computeSiloedDaTag(l2Token, TEE_REQUIRED_NULLIFIERS_DA_TAG);
  return findAllTaggedDaComponents(effect, siloedTag).slice(0, MAX_NULLIFIERS_PER_TX);
}

/** Returns up to MAX_L2_TO_L1_MSGS_PER_TX withdrawal message hashes emitted by `l2Token` in the effect. */
export async function extractWithdrawalMessageHashes(effect: TxEffect, l2Token: AztecAddress): Promise<Fr[]> {
  const siloedTag = await computeSiloedDaTag(l2Token, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG);
  return findAllTaggedDaComponents(effect, siloedTag).slice(0, MAX_L2_TO_L1_MSGS_PER_TX);
}

export async function extractMetadata(effect: TxEffect, l2Token: AztecAddress): Promise<TEEMetadata> {
  const siloedTag = await computeSiloedDaTag(l2Token, TEE_METADATA_DA_TAG);
  const index = findTaggedDaComponentIndex(effect, siloedTag);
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
