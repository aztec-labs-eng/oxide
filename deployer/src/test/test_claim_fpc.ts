import assert from 'node:assert/strict';
import { test } from 'node:test';

import { claimFpcPasswordHash, claimFpcSalt } from '../bridge/derive_claim_fpc_address.js';

test('ClaimFPC salt is stable for a bridge and changes with its environment or ID', () => {
  const salt = claimFpcSalt('dev', 'brg-v1');
  assert.match(salt, /^0x[0-9a-f]{64}$/);
  assert.equal(salt, '0x26e597b2ddd7b5a0eb498a173e962fcc10c339b3b8251b408f03fcf0968683f0');
  assert.equal(salt, claimFpcSalt('dev', 'brg-v1'));
  assert.notEqual(salt, claimFpcSalt('dev', 'brg-v2'));
  assert.notEqual(salt, claimFpcSalt('staging', 'brg-v1'));
});

test('ClaimFPC password hash matches the wallet team pin', async () => {
  // zkmoney web-wallet claim-fpc.test.ts pins this pair against a deployed contract's stored hash.
  assert.equal(
    await claimFpcPasswordHash('spike-password-do-not-ship'),
    '0x175f163047d921f09550e454fb6c604b232bab71fd827240e5962292ed6f624a',
  );
  assert.notEqual(await claimFpcPasswordHash('a'), await claimFpcPasswordHash('ab'));
});

test('ClaimFPC password must fit a str<31> of printable ASCII', async () => {
  await claimFpcPasswordHash('x'.repeat(31));
  for (const password of ['', 'x'.repeat(32), 'pässword', 'line\nbreak']) {
    await assert.rejects(claimFpcPasswordHash(password), /1 to 31 printable ASCII/);
  }
});
