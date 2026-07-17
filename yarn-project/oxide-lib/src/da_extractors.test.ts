import { Fr } from '@aztec/aztec.js/fields';
import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec/constants';
import { PrivateLog } from '@aztec/stdlib/logs';
import { TxEffect } from '@aztec/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import { extractMetadata } from './da_extractors.js';
import { TEE_METADATA_DA_TAG } from './oxide_constants.gen.js';

// Layout mirrors da.nr: fields[0] tagging, fields[1] DA tag, fields[2..7] the 5 metadata payload fields.
const METADATA_PAYLOAD = [11, 12, 13, 14, 15].map(n => new Fr(n));

function metadataLog(emittedLength: number): PrivateLog {
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[1] = new Fr(TEE_METADATA_DA_TAG);
  METADATA_PAYLOAD.forEach((f, i) => (fields[i + 2] = f));
  return new PrivateLog(fields as PrivateLog['fields'], emittedLength);
}

function effectWith(log: PrivateLog): TxEffect {
  const effect = TxEffect.empty();
  effect.privateLogs = [log];
  return effect;
}

describe('extractMetadata', () => {
  it('reads metadata from a fully-emitted log', () => {
    const metadata = extractMetadata(effectWith(metadataLog(7)));
    const got = [
      metadata.pubKeyXHi,
      metadata.pubKeyXLo,
      metadata.pubKeyYHi,
      metadata.pubKeyYLo,
      metadata.anchorBlockHash,
    ].map(f => f.toString());
    expect(got).toEqual(METADATA_PAYLOAD.map(f => f.toString()));
  });

  it('rejects a tag planted in unauthenticated padding', () => {
    // Tag sits at index 1 but is not emitted, so it must not be found.
    expect(() => extractMetadata(effectWith(metadataLog(1)))).toThrow(/found 0/);
  });

  it('rejects a metadata payload that is not fully emitted', () => {
    // Tag is emitted but the 5 payload fields live in padding beyond emittedLength.
    expect(() => extractMetadata(effectWith(metadataLog(2)))).toThrow(/not fully emitted|need at least/);
  });
});
