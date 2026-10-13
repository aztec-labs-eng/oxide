import assert from 'node:assert/strict';
import { test } from 'node:test';

import { claimFpcSalt } from '../bridge/derive_claim_fpc_address.js';
import { broadcasterSalt } from '../channel/derive_broadcaster_salt.js';

test('the Broadcaster salt is pinned to the environment and channel ID and separate from the bridge salts', () => {
  const salt = broadcasterSalt('dev', 'chn-v1');
  assert.equal(salt, '0x2f4f7b0dec33dfa4099c125f12c7140d95d55b0297c0b9e339bcdc0c1b29dc52');
  assert.notEqual(salt, broadcasterSalt('dev', 'chn-v2'));
  assert.notEqual(salt, broadcasterSalt('staging', 'chn-v1'));
  assert.notEqual(salt, claimFpcSalt('dev', 'brg-v1'));
  assert.notEqual(salt, broadcasterSalt('dev', 'sky-v1'));
  assert.notEqual(salt, broadcasterSalt('dev', 'ops-dev-006'));
  assert.throws(() => broadcasterSalt('dev', 'ops_dev_006'), /channel ID/);
});
