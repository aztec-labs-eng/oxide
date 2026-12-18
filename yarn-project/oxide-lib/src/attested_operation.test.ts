import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxEffect } from '@aztec-labs/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import {
  effectDigest,
  extractOperationGroup,
  extractOperationGroups,
  manifestDigest,
  manifestFields,
} from './attested_operation.js';
import { manifest, publication } from './testing/attested_operation.js';

describe('attested operation encoding', () => {
  it('matches the fixed Noir manifest, note, and withdrawal vectors', async () => {
    const digest = await manifestDigest(manifest);
    expect(manifestFields(manifest).map(f => f.toNumber())).toEqual([1, 2, 3, 4, 5, 6, 7, 0, 0, 2, 8, 9, 2, 10, 1]);
    expect(digest.toString()).toBe('0x21d3862d7c6cda5db861cc30c06b595f4c551cd3e46de9a7d16bbcd4e20010df');
    expect((await effectDigest(digest, 0, 1, new Fr(9))).toString()).toBe(
      '0x1534b1d05bcf79507212b44289bf5799d0411c4666487c8c38115fdd10a84f48',
    );
    expect((await effectDigest(digest, 1, 0, new Fr(10))).toString()).toBe(
      '0x1fa3cda2265af8744ce0a7304dc0dda0545c9d4799bbe2cb0329b3137e612885',
    );
  });

  it('selects the last complete pair and ignores malformed candidates', async () => {
    const first = await publication();
    const last = await publication(17);
    const malformed = await publication(18);
    malformed.logs[0].fields[6] = new Fr(1n << 160n);
    const effect = TxEffect.empty();
    effect.privateLogs = [...first.logs, ...last.logs, ...malformed.logs];
    const parsed = await extractOperationGroup(effect, manifest.tokenAddress, first.digest);
    // Cross-pairs use the last valid second chunk, as the Noir nested loops do.
    expect(parsed.metadata.registrationLeafIndex.toNumber()).toBe(18);
    expect(await extractOperationGroups(effect, manifest.tokenAddress)).toHaveLength(1);
  });

  it('rejects incomplete groups and changed commitments', async () => {
    const { digest, logs } = await publication();
    const effect = TxEffect.empty();
    effect.privateLogs = [logs[0]];
    await expect(extractOperationGroup(effect, manifest.tokenAddress, digest)).rejects.toThrow(/No complete/);
    effect.privateLogs = logs;
    logs[0].fields[13] = new Fr(88);
    await expect(extractOperationGroup(effect, manifest.tokenAddress, digest)).rejects.toThrow(/No complete/);
  });

  it('rejects each vector above its bound', () => {
    expect(() => manifestFields({ ...manifest, inputNullifiers: Array(5).fill(Fr.ONE) })).toThrow(/bound/);
    expect(() => manifestFields({ ...manifest, outputCommitments: Array(3).fill(Fr.ONE) })).toThrow(/bound/);
    expect(() => manifestFields({ ...manifest, withdrawalHashes: Array(2).fill(Fr.ONE) })).toThrow(/bound/);
  });
});
