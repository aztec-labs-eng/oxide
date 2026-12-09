import { Fr } from '@aztec-labs/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NULLIFIERS_PER_TX, PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PrivateLog, SiloedTag, Tag } from '@aztec-labs/stdlib/logs';
import { TxEffect } from '@aztec-labs/stdlib/tx';

import { beforeAll, describe, expect, it } from '@jest/globals';

import {
  TX_SIGNATURE_FIELDS,
  extractMetadata,
  extractRequiredNullifiers,
  extractTxSignature,
  extractWithdrawalMessageHashes,
  packTxSignature,
} from './da_extractors.js';
import {
  TEE_METADATA_DA_TAG,
  TEE_REQUIRED_NULLIFIERS_DA_TAG,
  TEE_TX_SIGNATURE_DA_TAG,
  TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
} from './oxide_constants.gen.js';
import { LMS_SIGNATURE_LENGTH } from './tee_lms.js';

// These tests are mirrored in noir-projects/oxide_token_contract/src/da.nr: every case here has a same-named test there
// with equivalent behavior. This helps ensure the enclave and the client perform equivalent validation checks.

// Layout mirrors da.nr: fields[0] the siloed DA tag, fields[1..4] the 4 metadata payload fields.
const METADATA_PAYLOAD = [11, 12, 13, 14].map(n => new Fr(n));
const FULLY_EMITTED = 1 + METADATA_PAYLOAD.length;
const TWO_POW_128 = 1n << 128n;
const TWO_POW_192 = 1n << 192n;
const TWO_POW_248 = 1n << 248n;
const PAYLOAD_FIELDS_PER_LOG = PRIVATE_LOG_SIZE_IN_FIELDS - 1;

let l2Token: AztecAddress;
let siloedMetadataTag: Fr;
let siloedRequiredNullifiersTag: Fr;
let siloedWithdrawalMessageHashesTag: Fr;
let siloedTxSignatureTag: Fr;

async function siloTag(tag: bigint, token: AztecAddress): Promise<Fr> {
  return (await SiloedTag.computeFromTagAndApp(new Tag(new Fr(tag)), token)).value;
}

beforeAll(async () => {
  l2Token = await AztecAddress.random();
  siloedMetadataTag = await siloTag(TEE_METADATA_DA_TAG, l2Token);
  siloedRequiredNullifiersTag = await siloTag(TEE_REQUIRED_NULLIFIERS_DA_TAG, l2Token);
  siloedWithdrawalMessageHashesTag = await siloTag(TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG, l2Token);
  siloedTxSignatureTag = await siloTag(TEE_TX_SIGNATURE_DA_TAG, l2Token);
});

/** The tx signature logs for `fields`, in full logs and one last log with the rest. */
function txSignatureLogs(fields: Fr[]): PrivateLog[] {
  const logs: PrivateLog[] = [];
  for (let i = 0; i < fields.length; i += PAYLOAD_FIELDS_PER_LOG) {
    logs.push(daLog(siloedTxSignatureTag, fields.slice(i, i + PAYLOAD_FIELDS_PER_LOG)));
  }
  return logs;
}

/** The signature whose byte `j` is `(j + 1) % 256`. */
function txSignature(): Buffer {
  return Buffer.from(Array.from({ length: LMS_SIGNATURE_LENGTH }, (_, j) => (j + 1) % 256));
}

function metadataLog(emittedLength: number, payload: Fr[] = METADATA_PAYLOAD): PrivateLog {
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[0] = siloedMetadataTag;
  payload.forEach((f, i) => (fields[i + 1] = f));
  return new PrivateLog(fields as PrivateLog['fields'], emittedLength);
}

function daLog(siloedTag: Fr, payload: Fr[], emittedLength = payload.length + 1): PrivateLog {
  const fields = Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS }, () => Fr.ZERO);
  fields[0] = siloedTag;
  payload.forEach((f, i) => (fields[i + 1] = f));
  return new PrivateLog(fields as PrivateLog['fields'], emittedLength);
}

/** The `count` fields `first, first + 1, ...`. */
function counting(first: number, count: number): Fr[] {
  return Array.from({ length: count }, (_, i) => new Fr(first + i));
}

function effectWith(...logs: PrivateLog[]): TxEffect {
  const effect = TxEffect.empty();
  effect.privateLogs = logs;
  return effect;
}

describe('metadata', () => {
  it('reads a fully emitted log', async () => {
    const metadata = await extractMetadata(effectWith(metadataLog(FULLY_EMITTED)), l2Token);
    const got = [
      metadata.lmsIdentifier,
      metadata.lmsRoot,
      metadata.anchorBlockHash,
      metadata.registrationLeafIndex,
    ].map(f => f.toString());
    expect(got).toEqual(METADATA_PAYLOAD.map(f => f.toString()));
  });

  it('rejects a tag in unauthenticated padding', async () => {
    // Siloed tag sits at index 0 but is not emitted, so it must not be found.
    await expect(extractMetadata(effectWith(metadataLog(0)), l2Token)).rejects.toThrow(/found 0/);
  });

  it('rejects a payload not fully emitted', async () => {
    // Tag is emitted but some of the 4 payload fields live in padding beyond emittedLength.
    for (let emitted = 1; emitted < FULLY_EMITTED; emitted++) {
      await expect(extractMetadata(effectWith(metadataLog(emitted)), l2Token)).rejects.toThrow(
        /not fully emitted|need at least/,
      );
    }
  });

  it('ignores a log of another token', async () => {
    const otherToken = await AztecAddress.random();
    await expect(extractMetadata(effectWith(metadataLog(FULLY_EMITTED)), otherToken)).rejects.toThrow(/found 0/);
  });

  it('rejects two tagged logs', async () => {
    await expect(
      extractMetadata(effectWith(metadataLog(FULLY_EMITTED), metadataLog(FULLY_EMITTED)), l2Token),
    ).rejects.toThrow(/found 2/);
  });

  it('reads a key at its size boundary', async () => {
    const payload = [new Fr(TWO_POW_128 - 1n), new Fr(TWO_POW_192 - 1n), new Fr(13), new Fr(14)];
    const metadata = await extractMetadata(effectWith(metadataLog(FULLY_EMITTED, payload)), l2Token);
    expect(metadata.lmsIdentifier.toBigInt()).toBe(TWO_POW_128 - 1n);
    expect(metadata.lmsRoot.toBigInt()).toBe(TWO_POW_192 - 1n);
  });

  it('rejects a key part wider than its size', async () => {
    const wideIdentifier = [new Fr(TWO_POW_128), new Fr(12), new Fr(13), new Fr(14)];
    await expect(extractMetadata(effectWith(metadataLog(FULLY_EMITTED, wideIdentifier)), l2Token)).rejects.toThrow(
      /exceeds 16 bytes/,
    );
    const wideRoot = [new Fr(11), new Fr(TWO_POW_192), new Fr(13), new Fr(14)];
    await expect(extractMetadata(effectWith(metadataLog(FULLY_EMITTED, wideRoot)), l2Token)).rejects.toThrow(
      /exceeds 24 bytes/,
    );
  });
});

describe('tx signature', () => {
  it('reads the bytes across its logs', async () => {
    const got = await extractTxSignature(effectWith(...txSignatureLogs(packTxSignature(txSignature()))), l2Token);
    expect(got).toEqual(txSignature());
  });

  it('rejects a missing field', async () => {
    const fields = packTxSignature(txSignature()).slice(0, TX_SIGNATURE_FIELDS - 1);
    await expect(extractTxSignature(effectWith(...txSignatureLogs(fields)), l2Token)).rejects.toThrow(/fields/);
  });

  it('rejects an extra field', async () => {
    const fields = [...packTxSignature(txSignature()), Fr.ZERO];
    await expect(extractTxSignature(effectWith(...txSignatureLogs(fields)), l2Token)).rejects.toThrow(/fields/);
  });

  it('rejects a field wider than its bytes', async () => {
    const wideFull = packTxSignature(txSignature());
    wideFull[0] = new Fr(wideFull[0].toBigInt() + TWO_POW_248);
    await expect(extractTxSignature(effectWith(...txSignatureLogs(wideFull)), l2Token)).rejects.toThrow(/exceeds/);
    const wideLast = packTxSignature(txSignature());
    wideLast[TX_SIGNATURE_FIELDS - 1] = new Fr(wideLast[TX_SIGNATURE_FIELDS - 1].toBigInt() + 1n);
    await expect(extractTxSignature(effectWith(...txSignatureLogs(wideLast)), l2Token)).rejects.toThrow(
      /past the signature/,
    );
  });
});

describe('DA set', () => {
  it('reads the emitted payload', async () => {
    const payload = [1, 2, 3].map(n => new Fr(n));
    const got = await extractRequiredNullifiers(effectWith(daLog(siloedRequiredNullifiersTag, payload)), l2Token);
    expect(got.map(f => f.toString())).toEqual(payload.map(f => f.toString()));
  });

  it('reads a trailing zero as an element', async () => {
    // A submitter can emit the signed set's own zero padding as an extra element; nothing in the log distinguishes
    // the two. The digest, which covers the element count, is what rejects it.
    const payload = [new Fr(1), new Fr(2), Fr.ZERO];
    const got = await extractRequiredNullifiers(effectWith(daLog(siloedRequiredNullifiersTag, payload)), l2Token);
    expect(got.length).toBe(3);
  });

  it('ignores a tag in unauthenticated padding', async () => {
    const got = await extractRequiredNullifiers(
      effectWith(daLog(siloedRequiredNullifiersTag, counting(1, 3), 0)),
      l2Token,
    );
    expect(got.length).toBe(0);
  });

  it('reads exactly the per-tx cap', async () => {
    const payload = counting(1, MAX_L2_TO_L1_MSGS_PER_TX);
    const got = await extractWithdrawalMessageHashes(
      effectWith(daLog(siloedWithdrawalMessageHashesTag, payload)),
      l2Token,
    );
    expect(got.map(f => f.toString())).toEqual(payload.map(f => f.toString()));
  });

  it('rejects more elements than the per-tx cap', async () => {
    const payload = counting(1, MAX_L2_TO_L1_MSGS_PER_TX + 1);
    await expect(
      extractWithdrawalMessageHashes(effectWith(daLog(siloedWithdrawalMessageHashesTag, payload)), l2Token),
    ).rejects.toThrow(/Too many withdrawal message hashes/);
  });

  it('rejects the cap exceeded across two logs', async () => {
    await expect(
      extractWithdrawalMessageHashes(
        effectWith(
          daLog(siloedWithdrawalMessageHashesTag, counting(1, MAX_L2_TO_L1_MSGS_PER_TX)),
          daLog(siloedWithdrawalMessageHashesTag, [new Fr(0xdead)]),
        ),
        l2Token,
      ),
    ).rejects.toThrow(/Too many withdrawal message hashes/);
  });

  it('reads a cap spread across full logs', async () => {
    const full = PRIVATE_LOG_SIZE_IN_FIELDS - 1;
    const rest = MAX_NULLIFIERS_PER_TX - 4 * full;
    const logs = [0, 1, 2, 3].map(i => daLog(siloedRequiredNullifiersTag, counting(1 + i * full, full)));
    logs.push(daLog(siloedRequiredNullifiersTag, counting(1 + 4 * full, rest)));
    const got = await extractRequiredNullifiers(effectWith(...logs), l2Token);
    expect(got.length).toBe(MAX_NULLIFIERS_PER_TX);
    expect(got[MAX_NULLIFIERS_PER_TX - 1].toNumber()).toBe(MAX_NULLIFIERS_PER_TX);
  });

  it('rejects a cap spread across full logs exceeded by one', async () => {
    const full = PRIVATE_LOG_SIZE_IN_FIELDS - 1;
    const rest = MAX_NULLIFIERS_PER_TX - 4 * full;
    const logs = [0, 1, 2, 3].map(i => daLog(siloedRequiredNullifiersTag, counting(1 + i * full, full)));
    logs.push(daLog(siloedRequiredNullifiersTag, counting(1 + 4 * full, rest + 1)));
    await expect(extractRequiredNullifiers(effectWith(...logs), l2Token)).rejects.toThrow(
      /Too many required nullifiers/,
    );
  });
});
