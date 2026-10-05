import assert from 'node:assert/strict';
import { test } from 'node:test';

import { claimFpcSalt } from '../bridge/derive_claim_fpc_address.js';
import { deriveL2TokenSalt } from '../bridge/derive_l2_token_salt.js';
import { broadcasterSalt } from '../channel/derive_broadcaster_salt.js';

test('L2 token salt is pinned to the environment and bridge ID and separate from ClaimFPC', () => {
  const salt = deriveL2TokenSalt('dev', 'brg-v1');
  assert.equal(salt, '0x26646e135b8e423628882b057a79c9c74604eb08a2ec2e71ba3be536cf07feb9');
  assert.notEqual(salt, deriveL2TokenSalt('dev', 'brg-v2'));
  assert.notEqual(salt, deriveL2TokenSalt('staging', 'brg-v1'));
  assert.notEqual(salt, claimFpcSalt('dev', 'brg-v1'));
  assert.notEqual(salt, deriveL2TokenSalt('dev', 'brg-dev-001'));
  assert.throws(() => deriveL2TokenSalt('dev', 'brg_dev_001'), /bridge ID/);
});

test('the Broadcaster salt is pinned to the environment and channel ID and separate from the bridge salts', () => {
  const salt = broadcasterSalt('dev', 'chn-v1');
  assert.equal(salt, '0x2f4f7b0dec33dfa4099c125f12c7140d95d55b0297c0b9e339bcdc0c1b29dc52');
  assert.notEqual(salt, broadcasterSalt('dev', 'chn-v2'));
  assert.notEqual(salt, broadcasterSalt('staging', 'chn-v1'));
  assert.notEqual(salt, deriveL2TokenSalt('dev', 'brg-v1'));
  assert.notEqual(salt, claimFpcSalt('dev', 'brg-v1'));
  assert.notEqual(salt, broadcasterSalt('dev', 'sky-v1'));
  assert.notEqual(salt, broadcasterSalt('dev', 'ops-dev-006'));
  assert.throws(() => broadcasterSalt('dev', 'ops_dev_006'), /channel ID/);
});
