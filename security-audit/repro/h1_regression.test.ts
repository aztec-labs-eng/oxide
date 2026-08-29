// Regression test for security finding H-1 — see security-audit/2026-08-tee-host-threat-model.md.
//
// `hints.previousBlockEndSpongeBlob` is rebuilt from raw caller input, and `Poseidon2Sponge` only behaves for
// `cacheSize` in [0, 3]. At `cacheSize = 0xFFFFFFFF` — one past the largest valid array index — `absorb` writes
// each field to a string property instead of an element, so `cacheSize == cache.length` never fires again, the
// sponge never duplexes, and every absorbed field is silently discarded. Both sponge checks then compute the
// same value, and `blockBlobFields` stops being authenticated at all.
//
// The forgery needs no secret and no cryptographic work. Blob data is public, so the attacker replays the genuine
// end-of-block sponge, zeroes the cache slots at or above `cacheSize` (which the honest duplex skips but the
// poisoned one folds in), and raises `cacheSize`. The result squeezes to a bit-identical hash.
import { Poseidon2Sponge, SpongeBlob } from '@aztec/blob-lib';
import { encodeBlockBlobData, makeBlockBlobData } from '@aztec/blob-lib/encoding';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import { Fr } from '@aztec/foundation/curves/bn254';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { MembershipWitness } from '@aztec/foundation/trees';
import { makeBlockHeader } from '@aztec/stdlib/testing';

import { testConstrained } from '@oxide/oxide-lib/constrained.js';
import { TxEffectsHintsSchema } from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';

import { verifyAndDecodeBlockBlobFields } from './verify_and_decode_tx_effects.js';

const POISON_CACHE_SIZE = 0xffffffff;

type SpongeOverrides = { cacheSize?: number; squeezeMode?: boolean; numAbsorbedFields?: number };

/** A structurally valid `TxEffectsHints` wire payload, with the sponge fields overridden. */
function wireHints(overrides: SpongeOverrides = {}): unknown {
  const header = makeBlockHeader(1);
  const hints = {
    txBlockHeader: header,
    previousBlockEndSpongeBlob: SpongeBlob.init(),
    previousBlockHeader: header,
    previousBlockArchiveMembershipWitness: new MembershipWitness(
      ARCHIVE_HEIGHT,
      0n,
      Array.from({ length: ARCHIVE_HEIGHT }, () => Fr.ZERO) as never,
    ),
    blockBlobFields: [],
    txIndexInBlock: 0,
  };
  const wire = JSON.parse(jsonStringify(hints));
  const sponge = wire.previousBlockEndSpongeBlob;
  if (overrides.cacheSize !== undefined) {
    sponge.sponge.cacheSize = overrides.cacheSize;
  }
  if (overrides.squeezeMode !== undefined) {
    sponge.sponge.squeezeMode = overrides.squeezeMode;
  }
  if (overrides.numAbsorbedFields !== undefined) {
    sponge.numAbsorbedFields = overrides.numAbsorbedFields;
  }
  return wire;
}

/** The genuine sponge state at the end of a block, plus the hash that block committed to. */
async function endOfBlock(): Promise<{ sponge: SpongeBlob; hash: Fr }> {
  const sponge = SpongeBlob.init();
  await sponge.absorb(encodeBlockBlobData(makeBlockBlobData({ numTxs: 2, isFirstBlock: true, seed: 7 })));
  return { sponge, hash: await sponge.clone().squeeze() };
}

/** Universal forgery: squeezes identically to `genuine`, but neutralises absorb. */
function forge(genuine: SpongeBlob): SpongeBlob {
  const g = genuine.clone();
  const cache = [0, 1, 2].map(i => (i < g.sponge.cacheSize ? g.sponge.cache[i]! : Fr.ZERO));
  const poisoned = new Poseidon2Sponge(cache as never, [...g.sponge.state] as never, POISON_CACHE_SIZE, false);
  return new SpongeBlob(poisoned, 0);
}

describe('H-1: caller-supplied sponge state is validated before it is trusted', () => {
  it('accepts every legal cacheSize', async () => {
    for (const cacheSize of [0, 1, 2, 3]) {
      await expect(TxEffectsHintsSchema.parseAsync(wireHints({ cacheSize }))).resolves.toBeDefined();
    }
  });

  it('rejects a cacheSize outside [0, 3]', async () => {
    for (const cacheSize of [-1, 4, 100, 65535, 2 ** 31, POISON_CACHE_SIZE, Number.MAX_SAFE_INTEGER]) {
      await expect(TxEffectsHintsSchema.parseAsync(wireHints({ cacheSize }))).rejects.toThrow();
    }
  });

  it('rejects a sponge already in squeeze mode', async () => {
    await expect(TxEffectsHintsSchema.parseAsync(wireHints({ squeezeMode: true }))).rejects.toThrow();
  });

  it('rejects a numAbsorbedFields outside [0, MAX_FIELDS]', async () => {
    for (const numAbsorbedFields of [-1, SpongeBlob.MAX_FIELDS + 1]) {
      await expect(TxEffectsHintsSchema.parseAsync(wireHints({ numAbsorbedFields }))).rejects.toThrow();
    }
  });

  // Documents why the bound matters: the forged sponge is indistinguishable from the genuine one at the
  // previous-block check, and it then absorbs nothing. Both halves are properties of @aztec/blob-lib, so the
  // schema bound is what keeps them out of reach — this test pins the premise the bound defends against.
  it('a poisoned sponge clears the previous-block check and then absorbs nothing', async () => {
    const { sponge, hash } = await endOfBlock();
    const forged = forge(sponge);
    expect((await forged.clone().squeeze()).equals(hash)).toBe(true);

    const absorbed = forged.clone();
    await absorbed.absorb(encodeBlockBlobData(makeBlockBlobData({ numTxs: 3, isFirstBlock: false, seed: 999 })));
    expect((await absorbed.squeeze()).equals(hash)).toBe(true);
  });

  // The regression guard. The schema bound cannot help a caller that builds the object in process, so the
  // function that authenticates the blob stream has to reject an unusable sponge on its own.
  it('refuses to authenticate anything under a poisoned sponge', async () => {
    const { sponge, hash } = await endOfBlock();
    const fabricated = encodeBlockBlobData(makeBlockBlobData({ numTxs: 3, isFirstBlock: false, seed: 999 }));
    await expect(
      verifyAndDecodeBlockBlobFields(testConstrained(forge(sponge)), fabricated, false, testConstrained(hash)),
    ).rejects.toThrow(/cacheSize/);
  });

  it('still authenticates an honest sponge', async () => {
    const first = encodeBlockBlobData(makeBlockBlobData({ numTxs: 2, isFirstBlock: true, seed: 7 }));
    const second = encodeBlockBlobData(makeBlockBlobData({ numTxs: 1, isFirstBlock: false, seed: 8 }));
    const running = SpongeBlob.init();
    await running.absorb(first);
    const endOfFirst = running.clone();
    await running.absorb(second);
    const decoded = await verifyAndDecodeBlockBlobFields(
      testConstrained(endOfFirst),
      second,
      false,
      testConstrained(await running.clone().squeeze()),
    );
    expect(decoded.txs.length).toBe(1);
  });
});
