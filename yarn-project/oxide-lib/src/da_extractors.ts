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

async function computeSiloedDaTag(contractAddress: AztecAddress, daTag: bigint): Promise<Fr> {
  return (await SiloedTag.computeFromTagAndApp(new Tag(new Fr(daTag)), contractAddress)).value;
}

/**
 * Finds the unique private log in `effect` carrying `daTag` siloed by `contractAddress`. Throws if zero or more
 * than one match is found, since we mirror the Noir contract's "exactly one" invariant.
 */
async function findTaggedDaComponentIndex(
  effect: TxEffect,
  contractAddress: AztecAddress,
  daTag: bigint,
): Promise<number> {
  const siloedDaTag = await computeSiloedDaTag(contractAddress, daTag);
  let count = 0;
  let index = -1;
  for (let i = 0; i < effect.privateLogs.length; i++) {
    const log = effect.privateLogs[i];
    // The tag must sit in the emitted (blob-committed) prefix; a tag in unauthenticated padding does not count.
    if (log.emittedLength > DA_TAG_INDEX && log.fields[DA_TAG_INDEX].equals(siloedDaTag)) {
      count += 1;
      index = i;
    }
  }
  if (count !== 1) {
    throw new Error(`Expected exactly one DA component tagged ${siloedDaTag}, found ${count}`);
  }
  return index;
}

/**
 * Collects the payload of every log tagged `daTag`. Mirrors fill_with_tagged_da_component in
 * noir-projects/oxide_token_contract/src/da.nr, whose comment explains why a zero element is inadmissible. The two
 * readers must reject the same sets: one a recipient accepts and an enclave does not is a note that syncs as valid
 * and can never be spent.
 *
 * @throws if any element is zero. The per-component cap is enforced by the callers below.
 */
async function findAllTaggedDaComponents(
  effect: TxEffect,
  contractAddress: AztecAddress,
  daTag: bigint,
): Promise<Fr[]> {
  const siloedTag = await computeSiloedDaTag(contractAddress, daTag);
  const payload = effect.privateLogs
    .filter(log => log.emittedLength > DA_TAG_INDEX && log.fields[DA_TAG_INDEX].equals(siloedTag))
    .map(log => log.fields.slice(DA_PAYLOAD_OFFSET, log.emittedLength))
    .flat();
  if (payload.some(field => field.isZero())) {
    throw new Error(`DA component tagged ${siloedTag} emits a zero element`);
  }
  return payload;
}

/** Returns tee notes emitted by `l2Token` in the effect.
 * @throws if more than MAX_NOTE_HASHES_PER_TX tee notes are emitted.
 */
export async function extractTeeNotes(effect: TxEffect, l2Token: AztecAddress): Promise<Fr[]> {
  const notes = await findAllTaggedDaComponents(effect, l2Token, TEE_NOTES_DA_TAG);
  if (notes.length > MAX_NOTE_HASHES_PER_TX) {
    throw new Error(`Too many tee notes: ${notes.length} > ${MAX_NOTE_HASHES_PER_TX}`);
  }
  return notes;
}

/** Returns required nullifiers emitted by `l2Token` in the effect.
 * @throws if more than MAX_NULLIFIERS_PER_TX required nullifiers are emitted.
 */
export async function extractRequiredNullifiers(effect: TxEffect, l2Token: AztecAddress): Promise<Fr[]> {
  const nullifiers = await findAllTaggedDaComponents(effect, l2Token, TEE_REQUIRED_NULLIFIERS_DA_TAG);
  if (nullifiers.length > MAX_NULLIFIERS_PER_TX) {
    throw new Error(`Too many required nullifiers: ${nullifiers.length} > ${MAX_NULLIFIERS_PER_TX}`);
  }
  return nullifiers;
}

/** Returns withdrawal message hashes emitted by `l2Token` in the effect.
 * @throws if more than MAX_L2_TO_L1_MSGS_PER_TX withdrawal message hashes are emitted.
 */
export async function extractWithdrawalMessageHashes(effect: TxEffect, l2Token: AztecAddress): Promise<Fr[]> {
  const hashes = await findAllTaggedDaComponents(effect, l2Token, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG);
  if (hashes.length > MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new Error(`Too many withdrawal message hashes: ${hashes.length} > ${MAX_L2_TO_L1_MSGS_PER_TX}`);
  }
  return hashes;
}

export async function extractMetadata(effect: TxEffect, l2Token: AztecAddress): Promise<TEEMetadata> {
  const index = await findTaggedDaComponentIndex(effect, l2Token, TEE_METADATA_DA_TAG);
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
