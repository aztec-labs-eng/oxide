import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimFpcSalt } from '../derive_claim_fpc_address.js';
import { deriveL2TokenSalt } from '../derive_l2_token_salt.js';

test('L2 token salt stays pinned to the bridge ID and separate from ClaimFPC', () => {
  const salt = deriveL2TokenSalt('brg-dev-cust-001');
  assert.equal(salt, '0x1418b63cbec2ef439b068cb5b8781da570ac605b205d2c98df529d74826fe73e');
  assert.notEqual(salt, deriveL2TokenSalt('brg-dev-cust-002'));
  assert.notEqual(salt, claimFpcSalt('brg-dev-cust-001'));
});
