import { SpongeBlob } from '@aztec/blob-lib';
import { encodeBlockBlobData, makeBlockBlobData } from '@aztec/blob-lib/encoding';
import { Fr } from '@aztec/foundation/curves/bn254';

import { type Constrained, testConstrained } from '@oxide/oxide-lib/constrained.js';

import { describe, expect, it } from '@jest/globals';

import { verifyAndDecodeBlockBlobFields } from './verify_and_decode_tx_effects.js';

function initSponge(): Constrained<SpongeBlob> {
  return testConstrained(SpongeBlob.init());
}

async function spongeHash(fields: Fr[]): Promise<Constrained<Fr>> {
  const sponge = SpongeBlob.init();
  await sponge.absorb(fields);
  return testConstrained(await sponge.squeeze());
}

describe('verifyAndDecodeBlockBlobFields', () => {
  const blockBlobData = makeBlockBlobData({ numTxs: 2, isFirstBlock: true });
  const fields = encodeBlockBlobData(blockBlobData);

  it('decodes a stream that matches the expected sponge blob hash', async () => {
    const decoded = await verifyAndDecodeBlockBlobFields(initSponge(), fields, true, await spongeHash(fields));
    expect(decoded.txs.length).toBe(2);
    expect(encodeBlockBlobData(decoded)).toEqual(fields);
  });

  it('rejects a stream whose sponge blob hash does not match', async () => {
    await expect(
      verifyAndDecodeBlockBlobFields(initSponge(), fields, true, testConstrained(Fr.random())),
    ).rejects.toThrow('Sponge blob hash mismatch');
  });

  it('rejects trailing fields even when the sponge blob hash matches', async () => {
    // squeeze() does not bind the absorbed field count, so a hash over a zero-extended stream can collide with the
    // committed one; the exhaustion check must reject the extension regardless.
    const extended = [...fields, Fr.ZERO];
    await expect(
      verifyAndDecodeBlockBlobFields(initSponge(), extended, true, await spongeHash(extended)),
    ).rejects.toThrow('trailing fields');
  });

  it('rejects a truncated stream with a decode error', async () => {
    const truncated = fields.slice(0, -1);
    await expect(
      verifyAndDecodeBlockBlobFields(initSponge(), truncated, true, await spongeHash(truncated)),
    ).rejects.toThrow('Failed to decode verified block blob fields');
  });
});
