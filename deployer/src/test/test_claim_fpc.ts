import assert from 'node:assert/strict';
import { test } from 'node:test';

import { claimFpcPasswordHash, claimFpcSalt, deriveClaimFpcAddress } from '../bridge/derive_claim_fpc_address.js';

// Published wallet-team counterfactuals from the upstream Oxide address-calculator test.
const classId = '0x302eef07488415309a38be86695bc85293867d69deff4182c8dc9e49da8f5a69';
const passwordHash = '0x1114f3631e1b6c488135cdb276c329a31736cd74a1755352346fddcc5185253c';

// TODO(OX-2040): The pins use the V2 contract address domain separator, and aztec 6.0.0-nightly.20261013 uses V3.
// Enable this test again with the wallet team's V3 pins. See https://linear.app/aztec-labs/issue/OX-2040
test('ClaimFPC address matches the published testnet counterfactual', { skip: 'OX-2040' }, async () => {
  const address = await deriveClaimFpcAddress({
    classId,
    passwordHash,
    salt: '0x0000000000000000000000000000000000000000636c61696d5f6670635f7634',
  });
  assert.equal(address, '0x1c8226711be1a947f4d1cc3261a5d42087d082852df74652ab18aba6daaf1644');
});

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
