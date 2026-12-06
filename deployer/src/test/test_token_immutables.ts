import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  computeTokenImmutablesHash,
  parseTokenImmutables,
  predictTokenInstance,
} from '../bridge/token_immutables.js';

const immutables = {
  portal: `0x${'1'.repeat(40)}`,
  teeRegistry: `0x${'2'.repeat(40)}`,
  name: 'Oxide Dev',
  symbol: 'OXIDE',
  decimals: 18,
  maxNoteAmount: '2583000000000000000000',
};

// The reference value comes from computeTokenImmutablesHash in yarn-project/oxide-lib/src/token_immutables.ts, run
// with node on the same immutables.
test('the token immutables hash matches the oxide-lib implementation', async () => {
  assert.equal(
    (await computeTokenImmutablesHash(immutables)).toString(),
    '0x1272b63ab9e7db7b544b5bcaa89acca421c93e3b109cc14d2138c784ff7abe4f',
  );
  for (const [field, value] of [
    ['portal', `0x${'3'.repeat(40)}`],
    ['teeRegistry', `0x${'3'.repeat(40)}`],
    ['name', 'Oxide Dev 2'],
    ['symbol', 'OXIDF'],
    ['decimals', 6],
    ['maxNoteAmount', '1'],
  ] as const) {
    assert.notEqual(
      (await computeTokenImmutablesHash({ ...immutables, [field]: value })).toString(),
      '0x1272b63ab9e7db7b544b5bcaa89acca421c93e3b109cc14d2138c784ff7abe4f',
      `${field} is part of the hash`,
    );
  }
});

test('the token address commits to the class and the immutables', async () => {
  const classId = `0x${'0'.repeat(63)}7`;
  const instance = await predictTokenInstance(classId, immutables);
  assert.equal(instance.salt.isZero(), true);
  assert.equal(instance.deployer.isZero(), true);
  assert.equal(instance.initializationHash.isZero(), true);
  assert.equal(instance.immutablesHash.toString(), (await computeTokenImmutablesHash(immutables)).toString());
  assert.equal((await predictTokenInstance(classId, immutables)).address.toString(), instance.address.toString());
  assert.notEqual(
    (await predictTokenInstance(classId, { ...immutables, maxNoteAmount: '1' })).address.toString(),
    instance.address.toString(),
  );
  assert.notEqual(
    (await predictTokenInstance(`0x${'0'.repeat(63)}8`, immutables)).address.toString(),
    instance.address.toString(),
  );
});

test('token immutables must fit the token storage', () => {
  assert.deepEqual(parseTokenImmutables(immutables), immutables);
  assert.throws(() => parseTokenImmutables({ ...immutables, name: 'x'.repeat(32) }), /token name must fit in 31 bytes/);
  assert.throws(() => parseTokenImmutables({ ...immutables, decimals: 256 }), /decimals/);
  assert.throws(
    () => parseTokenImmutables({ ...immutables, maxNoteAmount: (2n ** 128n).toString() }),
    /max note amount must fit in a u128/,
  );
  assert.throws(() => parseTokenImmutables({ ...immutables, extra: 1 }), /must contain/);
  assert.throws(() => parseTokenImmutables({ ...immutables, portal: '0x1' }), /token immutables.portal/);
});
