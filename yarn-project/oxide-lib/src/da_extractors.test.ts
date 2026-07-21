import { Fr } from '@aztec/aztec.js/fields';
import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec/constants';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { PrivateLog, SiloedTag, Tag } from '@aztec/stdlib/logs';
import { TxEffect } from '@aztec/stdlib/tx';

import { beforeAll, describe, expect, it } from '@jest/globals';

import { extractMetadata } from './da_extractors.js';
import { TEE_METADATA_DA_TAG } from './oxide_constants.gen.js';

// Layout mirrors da.nr: fields[0] the siloed DA tag, fields[1..5] the 5 metadata payload fields.
const METADATA_PAYLOAD = [11, 12, 13, 14, 15].map(n => new Fr(n));

let l2Token: AztecAddress;
let siloedMetadataTag: Fr;

beforeAll(async () => {
  l2Token = await AztecAddress.random();
  siloedMetadataTag = (await SiloedTag.computeFromTagAndApp(new Tag(new Fr(TEE_METADATA_DA_TAG)), l2Token)).value;
});

function metadataLog(emittedLength: number): PrivateLog {
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[0] = siloedMetadataTag;
  METADATA_PAYLOAD.forEach((f, i) => (fields[i + 1] = f));
  return new PrivateLog(fields as PrivateLog['fields'], emittedLength);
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
