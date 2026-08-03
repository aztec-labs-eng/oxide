import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec/constants';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { PrivateLog, SiloedTag, Tag } from '@aztec/stdlib/logs';
import { TxEffect } from '@aztec/stdlib/tx';

import { beforeAll, describe, expect, it } from '@jest/globals';

import { extractMetadata, extractRequiredNullifiers, extractWithdrawalMessageHashes } from './da_extractors.js';
import {
  TEE_METADATA_DA_TAG,
  TEE_REQUIRED_NULLIFIERS_DA_TAG,
  TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
} from './oxide_constants.gen.js';

// Layout mirrors da.nr: fields[0] the siloed DA tag, fields[1..5] the 5 metadata payload fields.
const METADATA_PAYLOAD = [11, 12, 13, 14, 15].map(n => new Fr(n));

let l2Token: AztecAddress;
let siloedMetadataTag: Fr;
let siloedRequiredNullifiersTag: Fr;
let siloedWithdrawalMessageHashesTag: Fr;

async function siloTag(tag: bigint, token: AztecAddress): Promise<Fr> {
  return (await SiloedTag.computeFromTagAndApp(new Tag(new Fr(tag)), token)).value;
}

beforeAll(async () => {
  l2Token = await AztecAddress.random();
  siloedMetadataTag = await siloTag(TEE_METADATA_DA_TAG, l2Token);
  siloedRequiredNullifiersTag = await siloTag(TEE_REQUIRED_NULLIFIERS_DA_TAG, l2Token);
  siloedWithdrawalMessageHashesTag = await siloTag(TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG, l2Token);
});

function metadataLog(emittedLength: number): PrivateLog {
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[0] = siloedMetadataTag;
  METADATA_PAYLOAD.forEach((f, i) => (fields[i + 1] = f));
  return new PrivateLog(fields as PrivateLog['fields'], emittedLength);
}

function daLog(siloedTag: Fr, payload: Fr[]): PrivateLog {
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[0] = siloedTag;
  payload.forEach((f, i) => (fields[i + 1] = f));
  return new PrivateLog(fields as PrivateLog['fields'], payload.length + 1);
}

function effectWith(log: PrivateLog): TxEffect {
  const effect = TxEffect.empty();
  effect.privateLogs = [log];
  return effect;
}

describe('extractMetadata', () => {
  it('reads metadata from a fully-emitted log', async () => {
    const metadata = await extractMetadata(effectWith(metadataLog(6)), l2Token);
    const got = [
      metadata.pubKeyXHi,
      metadata.pubKeyXLo,
      metadata.pubKeyYHi,
      metadata.pubKeyYLo,
      metadata.anchorBlockHash,
    ].map(f => f.toString());
    expect(got).toEqual(METADATA_PAYLOAD.map(f => f.toString()));
  });

  it('rejects a tag planted in unauthenticated padding', async () => {
    // Siloed tag sits at index 0 but is not emitted, so it must not be found.
    await expect(extractMetadata(effectWith(metadataLog(0)), l2Token)).rejects.toThrow(/found 0/);
  });

  it('rejects a metadata payload that is not fully emitted', async () => {
    // Tag is emitted but the 5 payload fields live in padding beyond emittedLength.
    await expect(extractMetadata(effectWith(metadataLog(1)), l2Token)).rejects.toThrow(
      /not fully emitted|need at least/,
    );
  });

  it('ignores a log whose siloed tag belongs to a different token', async () => {
    const otherToken = await AztecAddress.random();
    await expect(extractMetadata(effectWith(metadataLog(6)), otherToken)).rejects.toThrow(/found 0/);
  });
});

describe('DA set canonicalisation', () => {
  it('reads the emitted payload', async () => {
    const payload = [1, 2, 3].map(n => new Fr(n));
    const got = await extractRequiredNullifiers(effectWith(daLog(siloedRequiredNullifiersTag, payload)), l2Token);
    expect(got.map(f => f.toString())).toEqual(payload.map(f => f.toString()));
  });

  it('rejects a zero passed off as an emitted element', async () => {
    // The zero is the signed array's own padding, so `.storage()` and hence the TEE signature are unchanged by
    // emitting it. The enclave decodes unpadded tx effects and can never match it, so a reader that accepted the
    // longer set would call a note valid that no enclave will ever co-sign a spend of.
    const payload = [new Fr(1), new Fr(2), Fr.ZERO];
    await expect(
      extractRequiredNullifiers(effectWith(daLog(siloedRequiredNullifiersTag, payload)), l2Token),
    ).rejects.toThrow(/zero element/);
  });

  it('rejects more elements than the per-tx cap', async () => {
    const payload = Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX + 1 }, (_, i) => new Fr(i + 1));
    await expect(
      extractWithdrawalMessageHashes(effectWith(daLog(siloedWithdrawalMessageHashesTag, payload)), l2Token),
    ).rejects.toThrow(/Too many withdrawal message hashes/);
  });
});
